import crypto from "node:crypto";
import fs from "node:fs/promises";
import { assertBinding, hasLegacyWorkspace, normalizeAccount, tokenWorkspaceOf, workspaceOf } from "./identity.mjs";

export async function createSync({ jobs, request, stateFile = "/data/sync-state.json", now = Date.now }) {
  let state = {};
  try { state = JSON.parse(await fs.readFile(stateFile, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  let queue = Promise.resolve();
  let timer;
  let stopped = false;
  const save = async () => {
    await fs.writeFile(stateFile + ".tmp", JSON.stringify(state), { mode: 0o600 });
    await fs.rename(stateFile + ".tmp", stateFile);
  };
  const emailOf = account => String(account.credentials?.email || account.extra?.email || account.name || "").trim().toLowerCase();
  const remoteIdentity = account => ({
    accessToken: account.credentials?.access_token || "",
    refreshToken: account.credentials?.refresh_token || "",
    proxyID: account.proxy_id ?? null,
    proxyGroupID: account.proxy_group_id ?? null,
    concurrency: account.concurrency ?? null,
    priority: account.priority ?? null,
    rateMultiplier: account.rate_multiplier ?? null,
    status: account.status ?? null,
    schedulable: account.schedulable ?? null,
    groups: JSON.stringify(account.group_ids || account.groups || []),
  });

  async function poolGroups() {
    const groups = await request("/api/v1/admin/groups/all?platform=openai");
    if (!Array.isArray(groups)) throw new Error("号池分组响应异常，请检查 Sub2API 后重试");
    const available = new Map();
    for (const group of groups) {
      if (!Number.isSafeInteger(group?.id) || group.id <= 0 || group.platform !== "openai" || group.status !== "active" || group.auto_route_enabled) continue;
      if (!Number.isFinite(group.rate_multiplier) || group.rate_multiplier < 0) continue;
      available.set(group.id, {
        id: group.id,
        name: typeof group.name === "string" ? group.name.trim() : "",
        rate: group.rate_multiplier,
        exclusive: group.is_exclusive === true,
        defaultSelected: group.rate_multiplier >= 1.8 || group.is_exclusive === true,
      });
    }
    return [...available.values()].sort((left, right) => left.id - right.id);
  }

  async function resolvePoolGroups(ids) {
    const groups = await poolGroups();
    if (ids === undefined) {
      const defaults = groups.filter(group => group.defaultSelected).map(group => group.id);
      if (!defaults.length) throw new Error("没有可用的 1.8 倍及以上或专属 OpenAI 分组，请配置分组后重试同步");
      return defaults;
    }
    if (!Array.isArray(ids) || !ids.length) throw Object.assign(new Error("请至少选择一个号池分组"), { status: 400 });
    const available = new Set(groups.map(group => group.id));
    const missing = ids.filter(id => !available.has(id));
    if (missing.length) throw Object.assign(new Error(`号池分组 ${missing.map(id => "#" + id).join("、")} 不可用，请重新选择或恢复分组后重试`), { status: 409 });
    return [...new Set(ids)].sort((left, right) => left - right);
  }

  async function verifyBinding(job, original, workspaceID, previous) {
    const accountID = previous.accountID;
    if (!Number.isSafeInteger(accountID) || accountID <= 0) throw new Error("历史同步记录缺少有效账号编号，请核对原账号后重新授权，禁止自动新增");
    const binding = { accountID, email: job.email, workspace: workspaceID, allowLegacy: true };
    const endpoint = `/api/v1/admin/accounts/${accountID}`;
    let account = await request(endpoint);
    if (!assertBinding(account, binding)) return false;
    if (tokenWorkspaceOf(original) !== workspaceID) throw new Error(`账号 #${accountID}：旧版工作区缺少可信的授权令牌，未执行自动修复；请核对原账号后重新授权`);
    if (previous.workspaceID !== workspaceID) throw new Error(`账号 #${accountID}：历史同步记录缺少可信工作区，未执行自动修复；请管理员核对并补齐原账号的绑定记录后重试`);
    account = await request(endpoint);
    if (!assertBinding(account, binding)) return false;
    const result = await request("/api/v1/admin/accounts/bulk-update", {
      method: "POST",
      body: { account_ids: [accountID], credentials: { chatgpt_account_id: workspaceID }, extra: { account_id: workspaceID, chatgpt_account_id: workspaceID } },
    });
    if (result?.success !== 1 || result.failed !== 0 || !result.success_ids?.includes(accountID)) throw new Error(`账号 #${accountID}：工作区修复结果未确认，将重新读取并重试；请查看自动同步面板`);
    account = await request(endpoint);
    assertBinding(account, { ...binding, allowLegacy: false });
    if ([account.credentials?.chatgpt_account_id, account.extra?.chatgpt_account_id, account.extra?.account_id].some(value => value !== workspaceID)) throw new Error(`账号 #${accountID}：工作区字段尚未完整更新，请在自动同步面板重试`);
    return true;
  }

  async function push(job, force) {
    if (job.skipPool) return;
    if (job.deleted || state[job.id]?.deleting || job.status !== "completed" || !job.resultSaved) return;
    const previous = state[job.id];
    if (!force && previous?.status === "failed" && now() < previous.retryAt) return;
    let digest;
    try {
      const raw = await fs.readFile(job.outputPath, "utf8");
      const rawDigest = crypto.createHash("sha256").update(raw).digest("hex");
      digest = rawDigest;
      const bindingOnly = previous?.digest === digest;
      if (bindingOnly && previous.status === "synced" && !force && now() < previous.bindingCheckedAt + 60000) return;
      const payload = JSON.parse(raw);
      const original = payload.accounts?.[0];
      if (payload.type !== "sub2api-data" || payload.accounts?.length !== 1 || original.platform !== "openai" || original.type !== "oauth" || !original.credentials?.access_token || !original.credentials?.refresh_token) {
        throw new Error("授权文件与账号不匹配，请重新授权");
      }
      if (emailOf(original) !== job.email.toLowerCase()) {
        if (previous?.oauthStale && previous.accountID && String(previous.renamedFrom || "").toLowerCase() === emailOf(original) && String(previous.email || "").toLowerCase() === job.email.toLowerCase()) {
          const account = await request(`/api/v1/admin/accounts/${previous.accountID}`);
          assertBinding(account, { accountID: previous.accountID, email: job.email, workspace: previous.workspaceID, allowLegacy: true });
          state[job.id] = { ...previous, status: "synced", error: undefined, oauthStale: true, bindingCheckedAt: now(), updatedAt: previous.updatedAt };
          await save();
          return;
        }
        throw new Error("授权文件与账号不匹配，请重新授权");
      }
      const source = normalizeAccount(original);
      const workspaceID = workspaceOf(source);
      if (previous?.accountID && previous.workspaceID && previous.workspaceID !== workspaceID) throw new Error("重新授权选择了不同工作区，请核对原账号，禁止覆盖或自动新增");
      if (bindingOnly) {
        const migrated = await verifyBinding(job, original, workspaceID, previous);
        state[job.id] = { ...previous, status: "synced", error: undefined, retryAt: undefined, workspaceID, bindingCheckedAt: now(), updatedAt: migrated || previous.status !== "synced" ? new Date(now()).toISOString() : previous.updatedAt };
        await save();
        return;
      }
      const legacyMatch = account => account.id === previous?.accountID && hasLegacyWorkspace(account) && !workspaceOf(account) && tokenWorkspaceOf(original) === workspaceID && (previous.workspaceID === workspaceID || previous.digest === rawDigest);
      state[job.id] = { ...previous, email: job.email, status: "syncing", updatedAt: new Date().toISOString() };
      await save();
      const matches = [];
      let ambiguousLegacy = false;
      let emailExists = false;
      for (let page = 1; ; page++) {
        if (page > 100) throw new Error("账号查询结果过多，请在本项目核对重复账号");
        const result = await request(`/api/v1/admin/accounts?platform=openai&type=oauth&search=${encodeURIComponent(job.email)}&page_size=100&page=${page}`);
        if (!Array.isArray(result.items) || !Number.isInteger(result.pages)) throw new Error("账号查询响应格式异常，请检查本项目接口");
        for (const account of result.items) {
          if (account.platform !== "openai" || account.type !== "oauth" || account.parent_account_id || emailOf(account) !== job.email.toLowerCase()) continue;
          emailExists = true;
          if (workspaceOf(account) === workspaceID || legacyMatch(account)) matches.push(account);
          else if (!workspaceOf(account)) ambiguousLegacy = true;
        }
        if (page >= result.pages) break;
      }
      const linked = matches.find(account => account.id === previous?.accountID);
      if (matches.length > 1 && !linked) throw new Error("发现同邮箱同工作区的重复账号，请在本项目合并后重试");
      const renamedEmail = String(job.emailRenamedFrom || "").trim().toLowerCase();
      const canCreateRenamed = renamedEmail && renamedEmail !== job.email.toLowerCase() && !emailExists && tokenWorkspaceOf(original) === workspaceID;
      if (!matches.length && ((previous?.accountID && !canCreateRenamed) || ambiguousLegacy || (renamedEmail && emailExists))) throw new Error("原账号对应关系无法确认，请核对账号与工作区，禁止自动新增重复账号");
      let accountID;
      if (matches.length) {
        accountID = (linked || matches[0]).id;
        const existing = await request(`/api/v1/admin/accounts/${accountID}`);
        assertBinding(existing, { accountID, email: job.email, workspace: workspaceID, allowLegacy: legacyMatch(existing) || workspaceOf(existing) === workspaceID });
        if (previous?.resumeScheduling || (existing.status === "error" && /\b401\b/.test(existing.error_message || ""))) {
          state[job.id].resumeScheduling = true;
          await save();
        }
        await request(`/api/v1/admin/accounts/${accountID}/apply-oauth-credentials`, { method: "POST", body: { type: "oauth", credentials: source.credentials, extra: { account_id: workspaceID, chatgpt_account_id: workspaceID } } });
        await request(`/api/v1/admin/accounts/${accountID}/clear-error`, { method: "POST", body: {} });
        if (state[job.id].resumeScheduling) {
          await request(`/api/v1/admin/accounts/${accountID}/schedulable`, { method: "POST", body: { schedulable: true } });
        }
      } else {
        const groupIDs = await resolvePoolGroups(job.poolGroupIds);
        const { proxy_key, ...defaults } = source;
        const { openai_first_serve, ...extra } = source.extra;
        const body = {
          ...defaults,
          priority: 1,
          force_priority: job.forcePriority === true,
          concurrency: 10,
          group_ids: groupIDs,
          proxy_id: null,
          proxy_group_id: null,
          extra: { ...extra, openai_oauth_responses_websockets_v2_mode: "off", openai_oauth_responses_websockets_v2_enabled: false, responses_websockets_v2_enabled: false, openai_ws_enabled: false, codex_fingerprint_mode: "full" },
        };
        const created = await request("/api/v1/admin/accounts", { method: "POST", body, headers: { "Idempotency-Key": "tosub2-" + digest } });
        if (!Number.isSafeInteger(created.id) || created.id <= 0) throw new Error("新增账号响应无有效编号，请核对本项目后重试");
        accountID = created.id;
      }
      state[job.id] = { email: job.email, status: "synced", digest, accountID, workspaceID, bindingCheckedAt: now(), updatedAt: new Date(now()).toISOString() };
    } catch (error) {
      state[job.id] = { ...state[job.id], email: job.email, status: "failed", error: error.message, retryAt: now() + 60000, updatedAt: new Date(now()).toISOString() };
    }
    await save();
  }

  function run(operation) {
    const pending = queue.then(operation);
    queue = pending.catch(() => {});
    return pending;
  }
  function sync(job, force = false) {
    return run(() => push(job, force));
  }
  async function scan() {
    try { for (const job of jobs.values()) { if (stopped) break; await sync(job); } }
    catch { console.error("[sync] 同步状态保存失败，请检查数据目录权限和磁盘空间"); }
    finally { if (!stopped) timer = setTimeout(scan, 10000); }
  }
  return {
    sync,
    run,
    poolGroups,
    resolvePoolGroups,
    isDeleting(id) { return Boolean(state[id]?.deleting); },
    async markDeleting(job) {
      state[job.id] = { ...state[job.id], email: job.email, deleting: true, status: "deleting", error: "删除尚未完成，自动同步已暂停；请在删除弹窗核对该账号并重试", updatedAt: new Date().toISOString() };
      await save();
    },
    async renameEmail(job, oldEmail) {
      return run(async () => {
        if (job.skipPool) return { updated: false, unbound: true };
        const previous = state[job.id];
        const accountID = previous?.accountID;
        const newEmail = String(job.email || "").trim();
        const sourceEmail = String(oldEmail || "").trim();
        if (!Number.isSafeInteger(accountID) || accountID <= 0) return { updated: false, unbound: true };
        if (!previous.workspaceID || String(previous.workspaceID).startsWith("authsess_")) throw new Error(`账号 #${accountID}：历史同步记录缺少可信工作区，未修改远程邮箱`);
        if (sourceEmail.toLowerCase() === newEmail.toLowerCase()) return { updated: true, accountID };
        const endpoint = `/api/v1/admin/accounts/${accountID}`;
        const current = await request(endpoint);
        assertBinding(current, { accountID, email: sourceEmail, workspace: previous.workspaceID, allowLegacy: true });
        const before = remoteIdentity(current);
        const body = { account_ids: [accountID], credentials: { email: newEmail }, extra: { email: newEmail } };
        if (String(current.name || "").trim().toLowerCase() === sourceEmail.toLowerCase()) body.name = newEmail;
        const result = await request("/api/v1/admin/accounts/bulk-update", { method: "POST", body });
        if (result?.success !== 1 || result.failed !== 0 || !result.success_ids?.includes(accountID)) throw new Error(`账号 #${accountID}：邮箱更新结果未确认，远程邮箱仍是原地址`);
        const updated = await request(endpoint);
        assertBinding(updated, { accountID, email: newEmail, workspace: previous.workspaceID, allowLegacy: true });
        const after = remoteIdentity(updated);
        if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error(`账号 #${accountID}：邮箱更新时令牌、分组、代理、额度或调度发生变化，请立即在 Sub2API 核对该母账号`);
        state[job.id] = { ...previous, email: newEmail, renamedFrom: sourceEmail, oauthStale: true, status: "synced", error: undefined, bindingCheckedAt: now(), updatedAt: new Date(now()).toISOString() };
        await save();
        return { updated: true, accountID };
      });
    },
    async forget(id) { delete state[id]; await save(); },
    revision(id) { return state[id]?.digest; },
    workspace(id) { return state[id]?.workspaceID; },
    start() { void scan(); },
    async stop() { stopped = true; clearTimeout(timer); await queue; },
    status() { return Object.entries(state).filter(([id]) => jobs.has(id)).map(([id, item]) => ({ id, email: item.email, status: item.status, error: item.error, accountID: item.accountID, updatedAt: item.updatedAt })).sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt))); },
  };
}

export async function createRequest() {
  const base = process.env.SUB2API_URL || "http://sub2api:8080";
  if (base !== "http://sub2api:8080") throw new Error("Unexpected Sub2API destination");
  const key = (await fs.readFile(process.env.SUB2API_KEY_FILE || "/run/secrets/sub2api-key", "utf8")).trim();
  if (!key || key.length > 512 || /[\r\n]/.test(key)) throw new Error("Missing Sub2API integration key");
  return async (endpoint, options = {}) => {
    let response;
    try {
      response = await fetch(base + endpoint, { method: options.method || "GET", body: options.body ? JSON.stringify(options.body) : undefined, headers: { "content-type": "application/json", "x-api-key": key, ...options.headers }, signal: AbortSignal.timeout(options.timeoutMs || 30000), redirect: "error" });
    } catch { throw new Error("本项目接口连接失败，将自动重试，也可点击立即重试"); }
    if (!response.ok) {
      const error = new Error(`本项目接口返回 HTTP ${response.status}，请检查集成权限和账号后重试`);
      error.status = response.status;
      throw error;
    }
    const result = await response.json();
    if (result.code !== 0) throw new Error("本项目拒绝同步，请检查账号配置后重试");
    return result.data;
  };
}
