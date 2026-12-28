import fs from "node:fs/promises";
import path from "node:path";

const root = path.resolve(process.argv[2] || ".");
async function replace(file, before, after) {
  const target = path.join(root, file);
  const source = await fs.readFile(target, "utf8");
  if (!source.includes(before) && source.includes(after)) return;
  if (!source.includes(before) || source.indexOf(before) !== source.lastIndexOf(before)) throw new Error(`Upstream changed; review before deployment: ${file}`);
  await fs.writeFile(target, source.replace(before, after));
}
await replace("src/console-server.mjs", 'import react from "@vitejs/plugin-react";\nimport { createServer as createViteServer } from "vite";\nimport { emailChangeStatusText } from "./change-email.mjs";\nimport { createCredentialStore } from "./credential-store.mjs";', 'import { emailChangeStatusText } from "./change-email.mjs";\nimport { authorize, serveStatic, createCredentialStore } from "./server-security.mjs";\nimport { createSync, createRequest } from "./server-sync.mjs";\nimport { createRepair } from "./server-repair.mjs";');
await replace("src/console-server.mjs", 'const IDLE_BORROW_SLOTS = readIntegerEnv("TOSUB2_IDLE_BORROW_SLOTS", DEFAULT_IDLE_BORROW_SLOTS, 0);', 'const IDLE_BORROW_SLOTS = readIntegerEnv("TOSUB2_IDLE_BORROW_SLOTS", DEFAULT_IDLE_BORROW_SLOTS, 0);\nprocess.umask(0o077);');
await replace("src/console-server.mjs", "const jobs = new Map();", "const jobs = new Map();\nconst accountSync = await createSync({ jobs, request: await createRequest() });");
await replace("src/console-server.mjs", `const vite = await createViteServer({
  root: WEB_ROOT,
  configFile: false,
  appType: "spa",
  plugins: [react()],
  server: {
    middlewareMode: true,
    hmr: { port: hmrPort, clientPort: hmrPort },
  },
});`, `const accountRepair = await createRepair({
  jobs,
  sync: accountSync,
  request: await createRequest(),
  renew: job => withEmailJobLock(job.email, async () => {
    if (shuttingDown || job.deleted || jobs.get(job.id) !== job || !canForceRelogin(job)) return { started: false, reason: "任务正在进行中、已删除或服务正在关闭" };
    await reloadMissingJobCredentials(job);
    const eligibility = getAutoRepairEligibility(job);
    if (!eligibility.eligible) return { started: false, reason: eligibility.reason };
    await forceReloginJob(job);
    recordJobOperation(job, "automatic_relogin");
    await saveJobMetadata(job);
    return { started: true };
  }),
});
accountSync.start();
accountRepair.start();
externalBlockedJobIdsProvider = () => new Set(accountRepair.status().items.filter((item) => item.status === "blocked").map((item) => item.id));`);
await replace("src/console-server.mjs", "    enforceUtf8ContentType(res);", "    if (!await authorize(req, res)) return;\n    enforceUtf8ContentType(res);");
await replace("src/console-server.mjs", 'const consoleToken = crypto.randomBytes(24).toString("base64url");', '');
await replace("src/console-server.mjs", "      token: consoleToken,", "      token: req.consoleSession.token,");
await replace("src/console-server.mjs", "        retry: true,", "        retry: true,\n        sessionAuth: true,");
await replace("src/console-server.mjs", '  if (req.headers["x-console-token"] !== consoleToken) {', '  if (req.headers["x-console-token"] !== req.consoleSession.token) {');
await replace("src/console-server.mjs", `    vite.middlewares(req, res, (error) => {
      if (error) sendJson(res, 500, { error: error.message || "Page rendering failed" });
    });`, "    await serveStatic(req, res, requestUrl.pathname);");
await replace("src/console-server.mjs", '  if (req.method === "GET" && requestUrl.pathname === "/api/jobs") {', `  if (req.method === "GET" && requestUrl.pathname === "/api/auto-sync") {
    sendJson(res, 200, { items: accountSync.status(), repair: accountRepair.status() });
    return;
  }
  if (req.method === "GET" && requestUrl.pathname === "/api/auto-sync/groups") {
    sendJson(res, 200, { items: await accountSync.poolGroups() });
    return;
  }
  if (req.method === "POST" && requestUrl.pathname === "/api/auto-sync/retry") {
    const body = await readJson(req);
    const job = jobs.get(body.id);
    if (!job) throw httpError(404, "任务不存在，请刷新任务列表");
    await accountSync.sync(job, true);
    sendJson(res, 200, { items: accountSync.status(), repair: accountRepair.status() });
    return;
  }
  if (requestUrl.pathname.startsWith("/api/sub2api/")) {
    throw httpError(403, "已使用服务端自动同步，无需手动配置推送或开启号池监控");
  }
  if (req.method === "GET" && requestUrl.pathname === "/api/jobs") {`);
await replace("src/console-server.mjs", "  return { poolGroupIds: [...new Set(poolGroupIds)], forcePriority };", "  return { poolGroupIds: await accountSync.resolvePoolGroups(poolGroupIds), forcePriority };");
await replace("src/console-server.mjs", "        sub2apiUpload: true,", "        sub2apiUpload: false,");
await replace("src/console-server.mjs", "        sub2apiMonitor: true,", "        sub2apiMonitor: false,");
await replace("src/console-server.mjs", "    await finishSub2ApiAutoRepairSuccess(job);", "    await accountSync.sync(job);\n    await finishSub2ApiAutoRepairSuccess(job);");
await replace("src/console-server.mjs", "    queueSchedulingPaused = true;", "    queueSchedulingPaused = true;\n    await accountRepair.stop();");
await replace("src/console-server.mjs", "    await vite.close();", "    await accountSync.stop();");
await replace("src/console-server.mjs", 'console.log("[note] LAN access is enabled without authentication. Keep downloaded OAuth files private.");', 'console.log("[note] Console data and operations require session authentication.");');
await replace("src/tls-transport.mjs", "verifyTls: shouldVerifyTlsForProxy(proxy)", "verifyTls: true");
await replace("src/protocol-login.mjs", "options.mode ? { mode: options.mode } : undefined", "{ mode: options.mode || 0o600 }");
await replace("src/protocol-login.mjs", '  const chatgptAccountId = claims.sid || "";', '  const chatgptAccountId = authClaims.chatgpt_account_id || decodeJwtPayload(tokenSet.access_token)["https://api.openai.com/auth"]?.chatgpt_account_id || "";\n  if (!chatgptAccountId || chatgptAccountId.startsWith("authsess_")) throw new Error("OAuth token has no valid ChatGPT workspace ID");');
await replace("src/protocol-login.mjs", '      const accountId = claims.sid || credentials.chatgpt_account_id || "";', '      const accountId = authClaims.chatgpt_account_id || decodeJwtPayload(tokenSet.access_token)["https://api.openai.com/auth"]?.chatgpt_account_id || "";\n      if (!accountId || accountId.startsWith("authsess_")) throw new Error("OAuth token has no valid ChatGPT workspace ID");');
if (!(await fs.readFile(path.join(root, "src/protocol-login.mjs"), "utf8")).includes('path.join(path.dirname(sub2apiOutPath), "chatgpt-session.json")')) {
await replace("src/protocol-login.mjs", "      await writeJsonAtomic(sub2apiOutPath, sub2apiExport.data);", `      await writeJsonAtomic(sub2apiOutPath, sub2apiExport.data);
      await writePrivateJson(path.join(path.dirname(sub2apiOutPath), "chatgpt-session.json"), {
        version: 1,
        updated_at: new Date().toISOString(),
        email: sub2apiExport.account.credentials.email,
        chatgpt_base: chatgptBase,
        proxy_url: typeof transport.configuredProxy === "string" ? transport.configuredProxy : null,
        tls_profile: transport.identityProfile || transport.profile,
        cookies: client.jar.toJSON(),
      });`);
}
const webFile = path.join(root, "web/src/main.jsx");
let web = await fs.readFile(webFile, "utf8");
const start = web.indexOf('        <div className="provider-toolbar sub2api-toolbar"');
const end = web.indexOf('        <div className="provider-toolbar account-proxy-toolbar"', start);
if (start < 0 || end < 0) throw new Error("Upstream Sub2API toolbar changed");
web = 'import Auth, { Logout } from "./Auth.jsx";\nimport { sessionFetch as fetch } from "./session.js";\nimport SyncPanel from "./SyncPanel.jsx";\n' + web.slice(0, start) + '        <SyncPanel token={token} accountIssues={accountIssueCount} accountError={linkedAccountError} onChange={refreshLinkedAccounts} />\n\n' + web.slice(end);
await fs.writeFile(webFile, web);
await replace("web/src/main.jsx", "appRoot.render(<App />);", "appRoot.render(<Auth><App /></Auth>);");
await replace("web/src/main.jsx", '<Profile />', '<Profile><Logout /></Profile>');

await replace("src/console-server.mjs", 'import { createRepair } from "./server-repair.mjs";', 'import { createRepair } from "./server-repair.mjs";\nimport { createAccounts } from "./server-accounts.mjs";');
await replace("src/console-server.mjs", "const accountSync = await createSync({ jobs, request: await createRequest() });", "const accountRequest = await createRequest();\nconst accountSync = await createSync({ jobs, request: accountRequest });\nconst linkedAccounts = createAccounts({ jobs, sync: accountSync, request: accountRequest, lock: withEmailJobLock, removeLocal: deleteJobsByEmail });");
await replace("src/console-server.mjs", "    if (shuttingDown || job.deleted || jobs.get(job.id) !== job || !canForceRelogin(job))", "    if (shuttingDown || job.deleted || accountSync.isDeleting(job.id) || jobs.get(job.id) !== job || !canForceRelogin(job))");
await replace("src/console-server.mjs", '  if (requestUrl.pathname.startsWith("/api/sub2api/")) {', `  if (req.method === "POST" && requestUrl.pathname === "/api/linked-accounts") {
    const body = await readJson(req);
    sendJson(res, 200, { items: await linkedAccounts.details(resolveSelectedJobs(body.ids), body.includeStats !== false) });
    return;
  }
  if (requestUrl.pathname.startsWith("/api/sub2api/")) {`);
await replace("src/console-server.mjs", `    const emails = [...new Set(selected.map((job) => job.email.toLowerCase()))];
    await Promise.all(emails.map((email) => withEmailJobLock(email, () => deleteJobsByEmail(email))));
    sendJson(res, 200, { deleted: emails.length });`, `    if (body.deleteLinkedAccounts !== undefined && typeof body.deleteLinkedAccounts !== "boolean") throw httpError(400, "删除选项格式错误，请刷新页面后重试");
    sendJson(res, 200, await linkedAccounts.remove(selected, body.deleteLinkedAccounts === true, body.links));`);
await replace("src/console-server.mjs", "    jobs.delete(job.id);", "");
await replace("src/console-server.mjs", "    deleteStoredLoginCredentials(email),\n  ]);\n  scheduleQueuedJobs();", "    deleteStoredLoginCredentials(email),\n  ]);\n  matching.forEach((job) => jobs.delete(job.id));\n  scheduleQueuedJobs();");
await replace("src/console-server.mjs", "        sub2apiMonitor: false,", "        sub2apiMonitor: false,\n        linkedAccounts: true,");
await replace("web/src/main.jsx", 'import SyncPanel from "./SyncPanel.jsx";', 'import SyncPanel from "./SyncPanel.jsx";\nimport { LinkedAccount, DeleteDialog, WeeklyLimitTag } from "./Accounts.jsx";');
await replace("web/src/main.jsx", '  const [batchAction, setBatchAction] = useState("");', '  const [batchAction, setBatchAction] = useState("");\n  const [deleteJobs, setDeleteJobs] = useState(null);');
await replace("web/src/main.jsx", `    if (!window.confirm(\`确定删除选中的 \${selectedJobIds.size} 条任务吗？对应的本地授权文件也会被删除。\`)) return;
    setBatchAction("delete");
    try {
      await apiFetch(token, "/api/jobs/delete-batch", {
        method: "POST",
        body: JSON.stringify({ ids: [...selectedJobIds] }),
      });
      setJobs((current) => current.filter((job) => !selectedJobIds.has(job.id)));
      setSelectedJobIds(new Set());
      setError("");
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBatchAction("");
    }`, `    setDeleteJobs([...selectedJobIds].map((id) => jobSelectionIndex.find((job) => job.id === id) || { id, email: id }));`);
await replace("web/src/main.jsx", "    </main>\n  );\n}\n\nfunction EmptyState", `      {deleteJobs && <DeleteDialog token={token} jobs={deleteJobs} onClose={() => setDeleteJobs(null)} onDeleted={(ids) => {
        const deleted = new Set(ids);
        setJobs((current) => current.filter((job) => !deleted.has(job.id)));
        setSelectedJobIds((current) => new Set([...current].filter((id) => !deleted.has(id))));
      }} />}
    </main>
  );
}

function EmptyState`);
await replace("web/src/main.jsx", "{/* journal-weekly-tag */}", "<WeeklyLimitTag item={linkedAccount} />");
await replace("web/src/main.jsx", "  return <TaskRow {...props} />;", "  return <LinkedAccount token={props.token} job={props.job}>{actions => <TaskRow {...props} accountActions={actions} />}</LinkedAccount>;");

await replace("src/console-server.mjs", '  if (req.method === "POST" && requestUrl.pathname === "/api/linked-accounts") {', `  if (req.method === "POST" && ["/api/account-usage/refresh", "/api/group-usage/trend"].includes(requestUrl.pathname)) {
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    if (selected.length !== 1) throw httpError(400, "请选择一个有效账号后重试");
    const result = requestUrl.pathname === "/api/account-usage/refresh"
      ? await linkedAccounts.refreshUsage(selected[0])
      : await linkedAccounts.trend(selected[0], body.groupID);
    sendJson(res, 200, result);
    return;
  }
  if (req.method === "POST" && requestUrl.pathname === "/api/linked-accounts") {`);
await replace("src/console-server.mjs", '  if (req.method === "POST" && requestUrl.pathname === "/api/linked-accounts") {', `  if (req.method === "POST" && requestUrl.pathname === "/api/account-session") {
    const body = await readJson(req);
    const selected = resolveSelectedJobs([body.id]);
    if (selected.length !== 1) throw httpError(400, "请选择一个有效账号后重试");
    res.setHeader("cache-control", "no-store");
    sendJson(res, 200, { session: await linkedAccounts.session(selected[0]) });
    return;
  }
  if (req.method === "POST" && requestUrl.pathname === "/api/linked-accounts") {`);
await replace("src/console-server.mjs", "        linkedAccounts: true,", "        linkedAccounts: true,\n        usageInsights: true,\n        poolOptions: true,");
await replace("src/console-server.mjs", `async function publishEmailChange(job, oldEmail) {
  return { updated: false, unbound: true, oldEmail, email: job.email };
}`, `async function publishEmailChange(job, oldEmail) {
  return accountSync.renameEmail(job, oldEmail);
}`);
await replace("src/console-server.mjs", `function assertAccountUpdateAllowed(job) {
  return job;
}`, `function assertAccountUpdateAllowed(job) {
  if (accountSync.isDeleting(job.id)) throw httpError(409, \`\${job.email} 正在删除中，无法更新账号资料\`);
  return job;
}`);
await replace("src/console-server.mjs", `function assertPoolEnableAllowed(job) {
  return job;
}

function syncEnabledPoolJob(job) {
  return { synced: false };
}`, `function assertPoolEnableAllowed(job) {
  if (accountSync.isDeleting(job.id)) throw httpError(409, \`\${job.email} 正在删除中，无法转入号池\`);
  return job;
}

function syncEnabledPoolJob(job) {
  if (job.resultSaved) void accountSync.sync(job, true).catch(() => {});
  return { synced: Boolean(job.resultSaved) };
}`);
await replace("web/src/main.jsx", 'import SyncPanel from "./SyncPanel.jsx";', 'import SyncPanel from "./SyncPanel.jsx";\nimport { UsageMetrics, UsagePanel } from "./Usage.jsx";');
await replace("web/src/main.jsx", '        <div className="quota-metric"><span>配置总额度</span><strong>{totalQuota.text}</strong>{totalQuota.count > 0 && <small>覆盖 {totalQuota.count}/{jobs.length} 个账号</small>}</div>', '        <UsageMetrics items={items.map(({ item }) => item)} />');
await replace("web/src/main.jsx", '            <div className="quota-metric"><span>配置额度已用</span><strong>{usedQuota.text}</strong>{usedQuota.count > 0 && <small>覆盖 {usedQuota.count}/{jobs.length} 个账号</small>}</div>', '            <UsageMetrics secondary items={items.map(({ item }) => item)} />');
await replace("web/src/main.jsx", 'OAuth 订阅额度未提供；累计扣费见账号详情。在线指账号可调度。', '额度仅统计 15 分钟内且未过重置时间的快照；缺失或过期请在账号详情更新。在线指账号可调度。');
await replace("web/src/main.jsx", "{/* journal-usage-panel */}", '{screen === "usage" && <UsagePanel token={token} items={jobSelectionIndex.map(job => linkedAccountDetails[job.id]).filter(Boolean)} />}');
await replace("web/src/main.jsx", '    const refresh = async () => {\n      setLinkedAccountLoading(true);', '    const refresh = async () => {\n      if (document.visibilityState === "hidden") { timer = window.setTimeout(refresh, 15_000); return; }\n      setLinkedAccountLoading(true);');

if (!(await fs.readFile(path.join(root, "web/src/main.jsx"), "utf8")).includes("batchSessionOnly")) {
await replace("web/src/main.jsx", '  const [batchSkipPool, setBatchSkipPool] = useState(false);', '  const [batchSkipPool, setBatchSkipPool] = useState(false);\n  const [batchSessionOnly, setBatchSessionOnly] = useState(false);');
await replace("web/src/main.jsx", 'body: JSON.stringify({ text: batchText, proxyUrl: accountProxyUrl.trim(), skipPool: batchSkipPool }),', 'body: JSON.stringify({ text: batchText, proxyUrl: accountProxyUrl.trim(), skipPool: batchSkipPool, sessionOnly: batchSessionOnly }),');
await replace("web/src/main.jsx", '      setBatchSkipPool(false);\n      setBatchError("");', '      setBatchSkipPool(false);\n      setBatchSessionOnly(false);\n      setBatchError("");');
await replace("web/src/main.jsx", '<input type="checkbox" checked={batchSkipPool} disabled={batchBusy} onChange={(event) => setBatchSkipPool(event.target.checked)} />', '<input type="checkbox" checked={batchSkipPool} disabled={batchBusy} onChange={(event) => {\n                const checked = event.target.checked;\n                setBatchSkipPool(checked);\n                if (checked) setBatchSessionOnly(false);\n              }} />');
await replace("web/src/main.jsx", '            </label>\n            {batchError && <div className="dialog-error" role="alert">', '            </label>\n            <label className="batch-pool-option session-only-option">\n              <input type="checkbox" checked={batchSessionOnly} disabled={batchBusy} onChange={(event) => {\n                const checked = event.target.checked;\n                setBatchSessionOnly(checked);\n                if (checked) setBatchSkipPool(false);\n              }} />\n              <span><strong>仅获取 Session</strong><small>仅通过网页授权获取最新 Session JSON，保存后可复制；不执行 Codex 授权，也不导入号池。</small></span>\n            </label>\n            {batchError && <div className="dialog-error" role="alert">');
await replace("web/src/main.jsx", '              <LinkedAccount token={token} job={job} />\n              {job.skipPool && <span className="local-account-tag">仅授权 · 不入池</span>}', '              <LinkedAccount token={token} job={job} />\n              {job.sessionOnly\n                ? <span className="local-account-tag">仅获取 Session</span>\n                : job.skipPool && <span className="local-account-tag">仅授权 · 不入池</span>}');
}

if (!(await fs.readFile(path.join(root, "src/console-server.mjs"), "utf8")).includes("body.sessionOnly")) {
await replace("src/console-server.mjs", '    const skipPool = body.skipPool === true;\n    const checkMode = (existing) => {\n      if (existing && Boolean(existing.skipPool) !== skipPool) throw httpError(409, `${existing.email} 已有任务的号池设置不同，请从本批移除此邮箱，或使用与原任务相同的选项`);', '    if (body.sessionOnly !== undefined && typeof body.sessionOnly !== "boolean") throw httpError(400, "仅获取 Session 选项必须为布尔值");\n    const skipPool = body.skipPool === true;\n    const sessionOnly = body.sessionOnly === true;\n    if (skipPool && sessionOnly) throw httpError(400, "仅获取 Session 与不导入到号池不能同时勾选");\n    const checkMode = (existing) => {\n      if (existing && (Boolean(existing.skipPool) !== skipPool || Boolean(existing.sessionOnly) !== sessionOnly)) throw httpError(409, `${existing.email} 已有任务的授权模式不同，请从本批移除此邮箱，或使用与原任务相同的选项`);');
await replace("src/console-server.mjs", 'startJob(entry.email, entry, proxyUrl, { skipPool })', 'startJob(entry.email, entry, proxyUrl, { skipPool, sessionOnly })');
await replace("src/console-server.mjs", '  const id = crypto.randomUUID();\n  const outputDir = path.join(OUTPUT_ROOT, id);\n  const outputPath = path.join(outputDir, "sub2api-import-oauth.json");', '  const id = crypto.randomUUID();\n  const outputDir = path.join(OUTPUT_ROOT, id);\n  const outputPath = path.join(outputDir, "sub2api-import-oauth.json");\n  const sessionPath = path.join(outputDir, "chatgpt-session.json");');
await replace("src/console-server.mjs", '    skipPool: options.skipPool === true,\n    completedAt: null,\n    outputPath,', '    skipPool: options.skipPool === true || options.sessionOnly === true,\n    sessionOnly: options.sessionOnly === true,\n    sessionReady: false,\n    completedAt: null,\n    outputPath,\n    sessionPath,');
await replace("src/console-server.mjs", '    queuedMode: "full",\n    queuedAt: new Date().toISOString(),\n    queuedStartPrompt: "正在建立登录会话",', '    queuedMode: options.sessionOnly ? "session_only" : "full",\n    queuedAt: new Date().toISOString(),\n    queuedStartPrompt: options.sessionOnly ? "正在建立网页登录会话" : "正在建立登录会话",');
await replace("src/console-server.mjs", '  beginAuthorizationAutomationAttempt(job, "initial");', '  if (!job.sessionOnly) beginAuthorizationAutomationAttempt(job, "initial");');
await replace("src/console-server.mjs", 'async function prepareAndLaunchJob(job, mode, queueRunId) {\n  try {\n    if (["full", "totp_setup", "password_add", "change_email"].includes(mode)', 'async function prepareAndLaunchJob(job, mode, queueRunId) {\n  try {\n    if (mode === "session_only") {\n      job.sessionReady = false;\n      await removePrivateFile(job.sessionPath);\n    }\n    if (["full", "session_only", "totp_setup", "password_add", "change_email"].includes(mode)');
await replace("src/console-server.mjs", '        ]\n    : [\n        PROTOCOL_SCRIPT,\n        "--email",\n        job.email,\n        "--output-mode",\n        "sub2api",', '        ]\n    : mode === "session_only"\n      ? [PROTOCOL_SCRIPT, "--email", job.email, "--web-only", "--output-mode", "session", "--out", job.sessionPath, "--checkpoint", job.checkpointPath, "--verbose"]\n      : [\n        PROTOCOL_SCRIPT,\n        "--email",\n        job.email,\n        "--output-mode",\n        "sub2api",');
await replace("src/console-server.mjs", '  if (["canceled", "reauth_required"].includes(job.status)) {', '  if (mode === "session_only") {\n    if (code === 0 && job.sessionReady && (await fileExists(job.sessionPath))) {\n      job.loginCheckpointAvailable = false;\n      job.status = "completed";\n      job.prompt = "Session 获取完成，可以复制 Session JSON";\n      job.completedAt = new Date().toISOString();\n      touch(job);\n      await saveJobMetadata(job);\n      scheduleQueuedJobs();\n      return;\n    }\n    if (job.status !== "failed") failJob(job, signal ? `网页登录进程被 ${signal} 终止` : `网页登录进程退出，代码 ${code ?? "未知"}`);\n    scheduleQueuedJobs();\n    return;\n  }\n  if (["canceled", "reauth_required"].includes(job.status)) {');
await replace("src/console-server.mjs", '  if (scan.includes("[ok] Saved sub2api import:")) {\n    job.resultSaved = true;\n    setStage(job, "finalizing", "导入文件已生成，正在收尾");\n  }', '  if (scan.includes("[ok] Saved sub2api import:")) {\n    job.resultSaved = true;\n    setStage(job, "finalizing", "导入文件已生成，正在收尾");\n  }\n  if (scan.includes("[ok] Saved web session:")) {\n    job.sessionReady = true;\n    setStage(job, "finalizing", "网页登录完成，正在保存 Session");\n  }');
await replace("src/console-server.mjs", '  const resumingCheckpoint = job.status === "resume_available"\n    || (retryingSecurityCheck && await fileExists(job.checkpointPath));', '  const resumingCheckpoint = !job.sessionOnly && (job.status === "resume_available"\n    || (retryingSecurityCheck && await fileExists(job.checkpointPath)));');
await replace("src/console-server.mjs", '  beginAuthorizationAutomationAttempt(job, "manual_retry");\n  recordJobOperation(job, resumingCheckpoint ? "resume" : "reauthorize");', '  if (!job.sessionOnly) beginAuthorizationAutomationAttempt(job, "manual_retry");\n  recordJobOperation(job, job.sessionOnly ? "session_only" : resumingCheckpoint ? "resume" : "reauthorize");');
await replace("src/console-server.mjs", '  enqueueJob(job, "full", startPrompt);', '  enqueueJob(job, job.sessionOnly ? "session_only" : "full", job.sessionOnly ? "正在重新获取网页 Session" : startPrompt);');
await replace("src/console-server.mjs", '  beginAuthorizationAutomationAttempt(job, context.autoRepair ? "sub2api_monitor" : "manual_relogin");\n  recordJobOperation(job, context.autoRepair ? "automatic_relogin" : "relogin");', '  if (!job.sessionOnly) beginAuthorizationAutomationAttempt(job, context.autoRepair ? "sub2api_monitor" : "manual_relogin");\n  recordJobOperation(job, job.sessionOnly ? "session_only" : context.autoRepair ? "automatic_relogin" : "relogin");');
await replace("src/console-server.mjs", '  enqueueJob(job, "full", "正在强制重新登录并完成授权");', '  enqueueJob(job, job.sessionOnly ? "session_only" : "full", job.sessionOnly ? "正在重新建立网页登录会话" : "正在强制重新登录并完成授权");');
await replace("src/console-server.mjs", '    canDownload: Boolean(job.resultSaved),\n    loginMode: job.loginMode', '    canDownload: Boolean(job.resultSaved),\n    sessionOnly: Boolean(job.sessionOnly),\n    sessionReady: Boolean(job.sessionReady),\n    loginMode: job.loginMode');
await replace("src/console-server.mjs", '      const outputPath = path.join(outputDir, "sub2api-import-oauth.json");\n      const checkpointPath', '      const outputPath = path.join(outputDir, "sub2api-import-oauth.json");\n      const sessionPath = path.join(outputDir, "chatgpt-session.json");\n      const checkpointPath');
await replace("src/console-server.mjs", '        result_saved: Boolean(job.resultSaved),\n        skip_pool: Boolean(job.skipPool),', '        result_saved: Boolean(job.resultSaved),\n        skip_pool: Boolean(job.skipPool),\n        session_only: Boolean(job.sessionOnly),\n        session_ready: Boolean(job.sessionReady),');
}

if (!(await fs.readFile(path.join(root, "src/protocol-login.mjs"), "utf8")).includes('const sessionOnly = args.webOnly && outputMode === "session"')) {
await replace("src/protocol-login.mjs", '    if (outputMode !== "sub2api") {\n      await writeJsonAtomic(outPath, {\n        generated_at: new Date().toISOString(),\n        chatgpt_base: chatgptBase,\n        auth_base: authBase,\n        warning: "This file contains login cookies and OAuth data. Do not share it.",\n        cookies: client.jar.toJSON(),\n        web,\n        codex,\n      });\n      console.log(`[ok] Saved session data: ${outPath}`);', '    if (outputMode !== "sub2api") {\n      const sessionOnly = args.webOnly && outputMode === "session";\n      const sessionData = sessionOnly\n        ? { version: 1, updated_at: new Date().toISOString(), email, chatgpt_base: chatgptBase, proxy_url: typeof transport.configuredProxy === "string" ? transport.configuredProxy : null, tls_profile: transport.identityProfile || transport.profile, cookies: client.jar.toJSON() }\n        : { generated_at: new Date().toISOString(), chatgpt_base: chatgptBase, auth_base: authBase, warning: "This file contains login cookies and OAuth data. Do not share it.", cookies: client.jar.toJSON(), web, codex };\n      if (sessionOnly) await writePrivateJson(outPath, sessionData);\n      else await writeJsonAtomic(outPath, sessionData);\n      console.log(`[ok] Saved ${sessionOnly ? "web session" : "session data"}: ${outPath}`);');
}
