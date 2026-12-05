import fs from "node:fs/promises";
import path from "node:path";
import { assertBinding, workspaceOf } from "./identity.mjs";
import { createUsage, usageOf } from "./usage.mjs";

const terminal = new Set(["completed", "failed", "canceled", "reauth_required", "resume_available"]);
const sessionUrl = "https://chatgpt.com/api/auth/session";
const sessionFile = "chatgpt-session.json";
const emailOf = account => String(account?.credentials?.email || account?.extra?.email || account?.name || "").trim().toLowerCase();
const numberOrNull = value => typeof value === "number" && Number.isFinite(value) ? value : null;
const bindingCodes = new Set(["binding_mismatch", "legacy_workspace", "workspace_missing", "workspace_mismatch", "email_mismatch"]);

function quotaOf(account) {
  if (account.type === "oauth") return { supported: false, total: null, used: null };
  return {
    supported: true,
    total: numberOrNull(account?.quota_limit),
    used: numberOrNull(account?.quota_used),
    dailyTotal: numberOrNull(account?.quota_daily_limit),
    dailyUsed: numberOrNull(account?.quota_daily_used),
    weeklyTotal: numberOrNull(account?.quota_weekly_limit),
    weeklyUsed: numberOrNull(account?.quota_weekly_used),
  };
}

function reauthRequiredOf(account) {
  const message = String(account?.error_message || "");
  return /\b401\b|unauthori[sz]ed|invalid[_ -]?token|refresh[_ -]?token|authentication|认证|授权|登录/i.test(message);
}

function groupsOf(account) {
  const names = new Map();
  for (const id of account.group_ids || []) names.set(Number(id), `分组 #${id}`);
  for (const group of account.groups || []) names.set(Number(group.id), String(group.name || `分组 #${group.id}`));
  for (const item of account.account_groups || []) {
    const id = Number(item.group_id);
    names.set(id, String(item.group?.name || names.get(id) || `分组 #${id}`));
  }
  return [...names].filter(([id]) => Number.isSafeInteger(id) && id > 0).map(([id, name]) => ({ id, name }));
}

function cookieHeader(cookies, url = sessionUrl, now = Date.now()) {
  const target = new URL(url);
  return (Array.isArray(cookies) ? cookies : []).filter(cookie => {
    if (!cookie || typeof cookie.name !== "string" || typeof cookie.value !== "string" || typeof cookie.domain !== "string") return false;
    const domain = cookie.domain.replace(/^\./, "").toLowerCase();
    const pathName = typeof cookie.path === "string" && cookie.path ? cookie.path : "/";
    const expires = Number(cookie.expires || 0);
    return (target.hostname === domain || target.hostname.endsWith(`.${domain}`))
      && target.pathname.startsWith(pathName)
      && (!cookie.secure || target.protocol === "https:")
      && (!expires || expires > now);
  }).map(cookie => `${cookie.name}=${cookie.value}`).join("; ");
}

async function requestSession({ cookie, proxyUrl, profile: savedProfile }) {
  let transportModule;
  try { transportModule = await import("./tls-transport.mjs"); }
  catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    transportModule = await import("../../src/tls-transport.mjs");
  }
  const { browserIdentityForTlsProfile, TlsFingerprintTransport } = transportModule;
  const profile = String(savedProfile || process.env.TOSUB2_TLS_PROFILE || "chrome146").trim() || "chrome146";
  const identity = browserIdentityForTlsProfile(profile);
  const transport = new TlsFingerprintTransport({ enabled: true, profile, cloudflareSolver: false });
  try {
    await transport.configure(proxyUrl || null);
    const response = await transport.request("GET", sessionUrl, {
      headers: {
        accept: "application/json",
        "accept-language": identity.acceptLanguage,
        "cache-control": "no-cache",
        cookie,
        pragma: "no-cache",
        referer: "https://chatgpt.com/",
        "user-agent": identity.userAgent,
      },
      timeoutMs: 30_000,
    });
    return { status: response.status, text: await response.text() };
  } finally {
    await transport.close();
  }
}

export function createAccounts({ jobs, sync, request, lock, removeLocal, now = () => new Date(), usageStateFile, sessionRequest = requestSession }) {
  const usage = createUsage({ request, inspect, now: () => now().getTime(), stateFile: usageStateFile });
  function binding(job) {
    const item = sync.status().find(entry => entry.id === job.id);
    return Number.isSafeInteger(item?.accountID) && item.accountID > 0 ? item.accountID : null;
  }

  async function inspect(job) {
    if (jobs.get(job.id) !== job || job.deleted) throw new Error("任务已变化，请刷新列表后重试");
    if (job.sessionOnly) return { id: job.id, email: job.email, accountID: null, status: "local", message: job.sessionReady ? "Session 已获取；点击“复制 Session”会实时请求 ChatGPT 返回最新完整 JSON。" : "Session 尚未获取完成，请重新执行网页登录。" };
    if (job.skipPool) return { id: job.id, email: job.email, accountID: null, status: "local", message: "仅授权，未导入到号池；可勾选账号批量导出账密、2FA 和邮件接码资料。" };
    const accountID = binding(job);
    const entry = sync.status().find(item => item.id === job.id);
    const base = { id: job.id, email: job.email, accountID, syncStatus: entry?.status };
    if (!accountID) return { ...base, status: "unlinked", message: entry?.status === "failed" ? `同步失败：${entry.error || "服务暂不可用"}；请在自动同步面板重试。` : job.status === "completed" ? "授权已完成，等待自动同步；持续未完成请在同步面板检查并重试。" : "完成授权后将自动关联账号，可展开任务查看进度。" };
    let workspace = sync.workspace(job.id);
    if (!workspace) {
      try {
        const output = JSON.parse(await fs.readFile(job.outputPath, "utf8"));
        if (output.accounts?.length === 1 && emailOf(output.accounts[0]) === job.email.toLowerCase()) workspace = workspaceOf(output.accounts[0]);
      } catch {}
    }
    if (!workspace || workspace.startsWith("authsess_")) throw Object.assign(new Error(`账号 #${accountID}：缺少可信的工作区绑定，请管理员核对并补齐原账号的绑定记录后重试。`), { code: "workspace_missing" });
    let account;
    try { account = await request(`/api/v1/admin/accounts/${accountID}`); }
    catch (error) {
      if (error.status === 404) return { ...base, status: "missing", message: "关联账号已不存在，请先在 Sub2API 核对；确认后可清理本地任务。" };
      throw error;
    }
    assertBinding(account, { accountID, email: job.email, workspace });
    return {
      ...base,
      status: "ready",
      groups: groupsOf(account),
      accountStatus: String(account.status || ""),
      schedulable: account.schedulable === true,
      reauthRequired: reauthRequiredOf(account),
      quota: quotaOf(account),
      usage: usageOf(account, now().getTime()),
      deleting: sync.isDeleting(job.id),
      message: entry?.status === "failed" ? `同步或绑定校验失败：${entry.error || "服务暂不可用"}；请在自动同步面板重试。` : undefined,
    };
  }

  async function detail(job, includeStats = true) {
    try {
      if (jobs.get(job.id) !== job) throw new Error("任务已变化，请刷新页面后重试");
      const item = await inspect(job);
      if (!includeStats || item.status !== "ready") return item;
      const endDate = now().toISOString().slice(0, 10);
      const query = new URLSearchParams({ account_id: String(item.accountID), start_date: "1970-01-01", end_date: endDate, timezone: "UTC" });
      try {
        const stats = await request(`/api/v1/admin/usage/stats?${query}`);
        if (typeof stats?.total_actual_cost !== "number" || !Number.isFinite(stats.total_actual_cost)) throw new Error("invalid stats");
        return { ...item, userCost: stats.total_actual_cost, updatedAt: now().toISOString() };
      } catch {
        return { ...item, userCost: null, statsError: "累计扣费读取失败，请点击刷新重试；不影响已确认账号的删除" };
      }
    } catch (error) {
      const known = bindingCodes.has(error.code);
      return { id: job.id, email: job.email, accountID: binding(job), status: "error", code: known ? error.code : "read_failed", error: known ? error.message : `${String(error.message || "关联账号读取失败")}；请核对该账号后刷新重试。` };
    }
  }

  async function details(selected, includeStats = true) {
    const result = [];
    for (let offset = 0; offset < selected.length; offset += 4) result.push(...await Promise.all(selected.slice(offset, offset + 4).map(job => detail(job, includeStats))));
    return result;
  }

  async function session(job) {
    if (jobs.get(job.id) !== job || job.deleted) throw new Error(`${job.email}：任务已变化，请刷新列表后重试`);
    if (job.sessionOnly && !job.sessionReady) throw new Error(`${job.email}：Session 尚未获取完成，请先完成网页登录`);
    let saved;
    try {
      saved = JSON.parse(await fs.readFile(path.join(path.dirname(job.outputPath), sessionFile), "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") throw new Error(`${job.email}：没有可用的网页登录会话，请先点击“重新登录并授权”完成一次完整登录`);
      throw new Error(`${job.email}：网页登录会话文件不可读，请重新登录并授权后重试`);
    }
    if (saved?.version !== 1 || !Array.isArray(saved.cookies)) throw new Error(`${job.email}：网页登录会话格式异常，请重新登录并授权后重试`);
    if (String(saved.email || "").trim().toLowerCase() !== job.email.toLowerCase()) throw new Error(`${job.email}：网页登录会话与当前账号不一致，请重新登录并授权后重试`);
    const cookie = cookieHeader(saved.cookies);
    if (!cookie) throw new Error(`${job.email}：网页登录会话已过期，请重新登录并授权后重试`);
    let result;
    try {
      result = await sessionRequest({
        url: sessionUrl,
        cookie,
        proxyUrl: typeof saved.proxy_url === "string" ? saved.proxy_url : job.proxyUrl || null,
        profile: typeof saved.tls_profile === "string" ? saved.tls_profile : null,
      });
    } catch (error) {
      throw new Error(`${job.email}：Session 请求失败（${error.message || "网络异常"}），请稍后重试或重新登录并授权`);
    }
    if (!result || result.status < 200 || result.status >= 300) throw new Error(`${job.email}：Session 请求返回 HTTP ${result?.status || "未知"}，请重新登录并授权后重试`);
    let payload;
    try { payload = JSON.parse(result.text); }
    catch { throw new Error(`${job.email}：Session 接口没有返回有效 JSON，请稍后重试`); }
    const accessToken = payload?.accessToken || payload?.access_token;
    if (!payload || typeof payload !== "object" || Array.isArray(payload) || typeof accessToken !== "string" || !accessToken) {
      throw new Error(`${job.email}：Session 已失效或返回内容不完整，请重新登录并授权后重试`);
    }
    const responseEmail = String(payload?.user?.email || payload?.email || "").trim().toLowerCase();
    if (responseEmail && responseEmail !== job.email.toLowerCase()) throw new Error(`${job.email}：Session 返回了其他账号（${responseEmail}），请重新登录并授权后重试`);
    return result.text;
  }

  async function remove(selected, deleteLinkedAccounts, links = []) {
    const expected = new Map(Array.isArray(links) ? links.map(item => [item?.id, item?.accountID]) : []);
    const results = [];
    const completed = new Set();
    for (const job of selected) {
      const result = { id: job.id, email: job.email, accountID: binding(job), deleted: false };
      if (completed.has(job.id)) { results.push({ ...result, deleted: true }); continue; }
      try {
        await lock(job.email, () => sync.run(async () => {
          if (jobs.get(job.id) !== job) throw new Error("任务已变化，请刷新列表，勿重复提交旧任务");
          const matching = [...jobs.values()].filter(item => item.email.toLowerCase() === job.email.toLowerCase());
          if (deleteLinkedAccounts) {
            if (!terminal.has(job.status) || job.child) throw new Error("任务正在进行中，请先停止或完成授权后再联动删除");
            if (matching.length !== 1) throw new Error("同邮箱存在多条任务，请先核对关联账号，未执行联动删除");
            const item = await inspect(job);
            if (!expected.has(job.id) || expected.get(job.id) !== item.accountID) throw new Error("关联账号在确认后发生变化，请关闭弹窗重新核对账号编号");
            result.accountID = item.accountID;
            if (item.status === "ready") {
              await sync.markDeleting(job);
              try { await request(`/api/v1/admin/accounts/${item.accountID}`, { method: "DELETE" }); }
              catch (error) { if (error.status !== 404) throw error; }
              result.remoteDeleted = true;
            }
            if (item.status === "missing") result.remoteDeleted = true;
          }
          for (const item of matching) await sync.markDeleting(item);
          await removeLocal(job.email.toLowerCase());
          result.deleted = true;
          matching.forEach(item => completed.add(item.id));
          try { for (const item of matching) await sync.forget(item.id); }
          catch { result.warning = "任务已删除，但同步状态清理失败，请管理员检查数据目录权限"; }
        }));
      } catch (error) {
        result.error = `${result.remoteDeleted ? "本项目账号已删除，本地清理未完成。" : ""}${error.message || "删除失败"}；请核对该账号后重试删除`;
      }
      results.push(result);
    }
    return { results, deleted: results.filter(item => item.deleted).length, failed: results.filter(item => !item.deleted).length };
  }

  return { details, session, remove, refreshUsage: usage.refresh, trend: usage.trend };
}
