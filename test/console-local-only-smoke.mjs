import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = await fs.mkdtemp(path.join(os.tmpdir(), "tosub2-local-api-"));
const server = net.createServer();
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
await new Promise(resolve => server.close(resolve));
const base = `http://127.0.0.1:${port}`;
let child;
let exit;
let headers;
let logs = "";
const email = "local@example.invalid";
const password = "Fixture-password-42";
const secret = "JBSWY3DPEHPK3PXP";
const mailUrl = "https://mail.example.invalid/query";
const sessionEmail = "session@example.invalid";
try {
  await fs.cp(path.join(project, "src"), path.join(root, "src"), { recursive: true });
  for (const name of ["web", "node_modules"]) await fs.symlink(path.join(project, name), path.join(root, name), "junction");
  // Use production encryption in the isolated test; never touch the user's OS credential store.
  for (const name of ["security.mjs", "auth.mjs"]) await fs.copyFile(path.join(project, "deploy/server", name), path.join(root, "src", name));
  const entry = path.join(root, "src/console-server.mjs");
  const source = await fs.readFile(entry, "utf8");
  assert.ok(source.includes('from "./credential-store.mjs"'));
  await fs.writeFile(entry, source.replace('from "./credential-store.mjs"', 'from "./security.mjs"'));
  await fs.writeFile(path.join(root, "key"), crypto.randomBytes(32).toString("hex"));
  await fs.writeFile(path.join(root, "protocol.mjs"), `import fs from "node:fs/promises";
const arg = name => process.argv[process.argv.indexOf(name) + 1];
const email = arg("--email");
if (process.argv.includes("--change-email")) {
  const next = process.env.CHATGPT_NEW_EMAIL;
  if (next.startsWith("fail@")) { console.log("[email-change-failed] status=email_already_linked"); process.exit(1); }
  await fs.writeFile(arg("--email-change-result"), JSON.stringify({ version: 1, old_email: email, new_email: next }), { mode: 0o600 });
  if (!next.startsWith("missing@")) await fs.writeFile(arg("--email-change-session-out"), JSON.stringify({ version: 1, email: next, cookies: [{ name: "session", value: "changed", domain: "chatgpt.com", path: "/", secure: true }] }), { mode: 0o600 });
  console.log("[email-change-changed]");
  process.exit(0);
}
if (process.argv.includes("--web-only")) {
  const target = arg("--out");
  await fs.writeFile(${JSON.stringify(path.join(root, "session-args.json"))}, JSON.stringify(process.argv.slice(2)));
  await fs.writeFile(target, JSON.stringify({ version: 1, email, cookies: [{ name: "session", value: "fixture", domain: "chatgpt.com", path: "/", secure: true }] }), { mode: 0o600 });
  console.log("[ok] Saved web session: " + target);
  process.exit(0);
}
await fs.writeFile(arg("--sub2api-out"), JSON.stringify({type:"sub2api-data",accounts:[{name:email,platform:"openai",type:"oauth",credentials:{email,access_token:"FAKE_ACCESS",refresh_token:"FAKE_REFRESH",chatgpt_account_id:"fixture-workspace"}}]}));
console.log("[ok] Saved sub2api import: " + arg("--sub2api-out"));
`);
  await start();
  const created = await post("/api/jobs/batch", { text: `${email}----${password}----${secret}`, skipPool: true });
  assert.equal(created.status, 201);
  const job = (await created.json()).jobs[0];
  assert.equal(job.skipPool, true);
  await until(async () => (await page()).jobs.find(item => item.id === job.id)?.status === "completed");
  let result = await post("/api/jobs", { email, password, totpSecret: secret, mailApiUrl: mailUrl });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).job.skipPool, true, "credential updates must keep local-only mode");
  const exported = await post("/api/jobs/export-source", { ids: [job.id], format: "credentials" });
  assert.equal(exported.status, 200);
  assert.equal(exported.headers.get("cache-control"), "no-store");
  assert.equal((await exported.text()).trim(), `${email}----${password}----${secret}`);
  const legacy = await post("/api/jobs/export-source", { ids: [job.id] });
  assert.equal((await legacy.text()).trim(), `${email}----${password}----${mailUrl}----${secret}`);
  const conflict = await post("/api/jobs/batch", { text: `${email}----${password}` });
  assert.equal(conflict.status, 409);
  assert.match((await conflict.json()).error, /local@example.invalid.*模式不同.*移除/);
  const invalid = await post("/api/jobs/batch", { text: "invalid@example.invalid", skipPool: "true" });
  assert.equal(invalid.status, 400);
  const regular = await post("/api/jobs/batch", { text: "regular@example.invalid" });
  const regularJob = (await regular.json()).jobs[0];
  assert.equal(regularJob.skipPool, false);
  assert.equal(regularJob.forcePriority, false);
  assert.equal(regularJob.poolGroupIds, undefined);
  for (const options of [{ poolGroupIds: [] }, { poolGroupIds: [0] }, { poolGroupIds: ["2"] }, { forcePriority: "true" }, { skipPool: true, poolGroupIds: [2] }, { sessionOnly: true, forcePriority: true }]) {
    const rejected = await post("/api/jobs/batch", { text: "bad-group@example.invalid", ...options });
    assert.equal(rejected.status, 400);
  }
  const custom = await post("/api/jobs/batch", { text: "custom@example.invalid", poolGroupIds: [2, 3, 2], forcePriority: true });
  assert.equal(custom.status, 201);
  const customJob = (await custom.json()).jobs[0];
  assert.deepEqual(customJob.poolGroupIds, [2, 3]);
  assert.equal(customJob.forcePriority, true);
  const sessionCreated = await post("/api/jobs/batch", { text: `${sessionEmail}----${password}`, sessionOnly: true });
  assert.equal(sessionCreated.status, 201);
  const sessionJob = (await sessionCreated.json()).jobs[0];
  assert.equal(sessionJob.sessionOnly, true);
  assert.equal(sessionJob.skipPool, true, "session-only mode must force no-pool locally");
  assert.equal(sessionJob.canDownload, false, "session-only mode must not create OAuth import output");
  await until(async () => {
    const item = (await page()).jobs.find(job => job.id === sessionJob.id);
    return item?.sessionReady === true && item?.status === "completed";
  });
  const sessionArgs = JSON.parse(await fs.readFile(path.join(root, "session-args.json"), "utf8"));
  assert.equal(sessionArgs.includes("--web-only"), true);
  assert.deepEqual(sessionArgs.slice(sessionArgs.indexOf("--output-mode"), sessionArgs.indexOf("--output-mode") + 2), ["--output-mode", "session"]);
  assert.equal(sessionArgs.includes("--sub2api-out"), false, "session-only mode must never request an OAuth import output");
  const sessionFile = path.join(root, "jobs", sessionJob.id, "chatgpt-session.json");
  const savedSession = JSON.parse(await fs.readFile(sessionFile, "utf8"));
  assert.equal(savedSession.email, sessionEmail);
  assert.equal((await fs.stat(sessionFile)).mode & 0o777, 0o600, "session file must be private");
  const sessionConflict = await post("/api/jobs/batch", { text: sessionEmail });
  assert.equal(sessionConflict.status, 409, "existing session-only task cannot silently change authorization mode");
  assert.equal((await post("/api/jobs/batch", { text: "invalid@example.invalid", skipPool: true, sessionOnly: true })).status, 400);
  const sessionState = async () => (await page()).jobs.find(item => item.id === sessionJob.id);
  assert.equal((await sessionState()).canChangeEmail, true);
  const change = data => post(`/api/jobs/${sessionJob.id}/change-email`, data);
  assert.equal((await change({ newEmail: "fail@example.invalid", mailApiUrl: mailUrl })).status, 200);
  await until(async () => (await sessionState()).emailChangeError && !(await sessionState()).pendingNewEmail);
  assert.equal((await sessionState()).sessionReady, true);
  assert.equal((await sessionState()).email, sessionEmail);
  assert.equal((await sessionState()).status, "completed");
  assert.equal((await change({ newEmail: "changed@example.invalid", mailApiUrl: mailUrl })).status, 200);
  await until(async () => (await sessionState()).email === "changed@example.invalid" && (await sessionState()).status === "completed");
  assert.equal((await sessionState()).sessionReady, true);
  assert.equal((await sessionState()).sessionOnly, true);
  assert.equal((await sessionState()).canDownload, false);
  assert.equal(JSON.parse(await fs.readFile(sessionFile, "utf8")).email, "changed@example.invalid");
  await assert.rejects(fs.access(path.join(root, "jobs", sessionJob.id, "sub2api-import-oauth.json")), { code: "ENOENT" });
  assert.equal((await post("/api/email-pool/import", { provider: "assurivo", text: "pooled@example.invalid----fixture-code\nmanual@example.invalid----manual-code" })).status, 200);
  const manualUse = await post("/api/email-pool/use", { email: "manual@example.invalid" });
  assert.equal(manualUse.status, 200);
  assert.equal((await manualUse.json()).items.find(item => item.email === "manual@example.invalid").manualUsed, true);
  const manualPickup = await post("/api/email-pool/pickup", { email: "manual@example.invalid" });
  assert.equal(manualPickup.status, 200, "manually used mailboxes remain available for pickup");
  assert.equal((await manualPickup.json()).url, "https://assurivo.com/console/open.php?mail=manual%40example.invalid&pwd=manual-code&limit=5");
  const pickup = await post("/api/email-pool/pickup", { email: "pooled@example.invalid" });
  assert.equal(pickup.status, 200);
  assert.equal(pickup.headers.get("cache-control"), "no-store");
  assert.equal((await pickup.json()).url, "https://assurivo.com/console/open.php?mail=pooled%40example.invalid&pwd=fixture-code&limit=5");
  const noToken = await fetch(base + "/api/email-pool/pickup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "pooled@example.invalid" }) });
  assert.equal(noToken.status, 403);
  assert.equal((await change({ usePool: true })).status, 200);
  await until(async () => (await sessionState()).email === "pooled@example.invalid" && (await sessionState()).status === "completed");
  const poolState = await fetch(base + "/api/email-pool", { headers }).then(r => r.json());
  assert.equal(poolState.items.find(item => item.email === "manual@example.invalid").status, "used");
  assert.equal(poolState.items.find(item => item.email === "pooled@example.invalid").status, "used");
  assert.equal(JSON.stringify(poolState).includes("fixture-code"), false);
  assert.equal((await change({ newEmail: "missing@example.invalid", mailApiUrl: mailUrl })).status, 200);
  await until(async () => (await sessionState()).email === "missing@example.invalid" && (await sessionState()).status === "completed");
  assert.equal((await sessionState()).sessionReady, false);
  assert.match((await sessionState()).emailChangeError, /重新获取 Session.*不要重复换绑/);
  await assert.rejects(fs.access(sessionFile), { code: "ENOENT" });
  assert.equal((await post(`/api/jobs/${sessionJob.id}/relogin`, {})).status, 200);
  await until(async () => (await sessionState()).sessionReady);
  const download = await post("/api/jobs/download-batch", { ids: [job.id] });
  assert.equal(download.status, 200, "local-only task must retain authorization download");
  await until(async () => (await page()).jobs.every(item => item.status === "completed"));
  await stop();
  const meta = JSON.parse(await fs.readFile(path.join(root, "jobs", job.id, "job-meta.json"), "utf8"));
  assert.equal(meta.skip_pool, true);
  await start();
  const restoredPool = (await page()).jobs.find(item => item.id === customJob.id);
  assert.deepEqual(restoredPool.poolGroupIds, [2, 3]);
  assert.equal(restoredPool.forcePriority, true);
  const repeated = await post("/api/jobs/batch", { text: customJob.email, poolGroupIds: [7], forcePriority: false });
  const kept = (await repeated.json()).jobs[0];
  assert.deepEqual(kept.poolGroupIds, [2, 3]);
  assert.equal(kept.forcePriority, true);
  console.log("PASS: pool options validation, restart persistence and existing task preservation");
  const restored = (await page()).jobs.find(item => item.id === job.id);
  assert.equal(restored.skipPool, true);
  assert.equal(restored.autoRepairEligible, false);
  assert.equal(restored.canDownload, true);
  const restoredSession = (await page()).jobs.find(item => item.id === sessionJob.id);
  assert.equal(restoredSession.email, "missing@example.invalid");
  assert.equal(restoredSession.canChangeEmail, true);
  assert.equal(restoredSession.sessionOnly, true);
  assert.equal(restoredSession.sessionReady, true);
  assert.equal(restoredSession.canDownload, false);
  await stop();
  await fs.writeFile(sessionFile, JSON.stringify({ version: 1, email: "recovered@example.invalid", cookies: [] }), { mode: 0o600 });
  await fs.writeFile(path.join(root, "jobs", sessionJob.id, "email-change-result.json"), JSON.stringify({ version: 1, old_email: "missing@example.invalid", new_email: "recovered@example.invalid" }), { mode: 0o600 });
  await start();
  await until(async () => (await sessionState()).email === "recovered@example.invalid");
  assert.equal((await sessionState()).sessionReady, true);
  assert.equal((await sessionState()).sessionOnly, true);
  assert.equal((await sessionState()).canDownload, false);
  const afterRestart = await post("/api/jobs/export-source", { ids: [job.id], format: "credentials" });
  assert.equal((await afterRestart.text()).trim(), `${email}----${password}----${secret}`);
  await post("/api/mail-request-config", { config: { method: "POST", url: mailUrl, headers: {} } });
  result = await post("/api/jobs", { email, password, totpSecret: secret, mailRequestBody: '{"mailbox_id":"fixture"}' });
  assert.equal(result.status, 200);
  const postExport = await post("/api/jobs/export-source", { ids: [job.id], format: "credentials" });
  assert.equal((await postExport.text()).trim(), `${email}----${password}----${secret}`);
  // Test 7-color rotation for non-pool batches (same color per batch, rotating 0..6, persisting across restart)
  const batchColors = [];
  for (let i = 0; i < 8; i++) {
    const res = await post("/api/jobs/batch", {
      text: `rot-a-${i}@example.invalid----pass${i}----${secret}\nrot-b-${i}@example.invalid----pass${i}----${secret}`,
      skipPool: true,
    });
    assert.equal(res.status, 201);
    const createdJobs = (await res.json()).jobs;
    assert.equal(createdJobs.length, 2);
    assert.equal(createdJobs[0].localBatchColor, createdJobs[1].localBatchColor, "jobs in the same non-pool batch must share one color");
    assert.ok(createdJobs[0].localBatchId && createdJobs[0].localBatchId === createdJobs[1].localBatchId, "jobs in the same non-pool batch must share one localBatchId");
    batchColors.push(createdJobs[0].localBatchColor);
  }
  for (let i = 1; i < batchColors.length; i++) {
    assert.equal(batchColors[i], (batchColors[i - 1] + 1) % 7, "non-pool batch colors must rotate across 7 colors");
  }
  assert.equal(batchColors[7], batchColors[0], "8th batch wraps back to the 1st batch color");
  // Test enable-pool: reject session-only, already-pool, and invalid pool options; allow local-only and persist across restart
  assert.equal((await post("/api/jobs/enable-pool", { ids: [sessionJob.id] })).status, 409, "session-only job cannot be enabled for pool");
  assert.equal((await post("/api/jobs/enable-pool", { ids: [customJob.id] })).status, 409, "already-pool job cannot be enabled again");
  assert.equal((await post("/api/jobs/enable-pool", { ids: [job.id], poolGroupIds: [] })).status, 400, "empty poolGroupIds must be rejected");
  assert.equal((await post("/api/jobs/enable-pool", { ids: [job.id], forcePriority: "yes" })).status, 400, "non-boolean forcePriority must be rejected");
  const enabledRes = await post("/api/jobs/enable-pool", { ids: [job.id], poolGroupIds: [1, 3], forcePriority: true });
  assert.equal(enabledRes.status, 200);
  const enabledBody = await enabledRes.json();
  assert.equal(enabledBody.updated, 1);
  assert.equal(enabledBody.jobs[0].skipPool, false);
  assert.equal(enabledBody.jobs[0].localBatchColor, null, "promoted pool job must clear localBatchColor");
  assert.deepEqual(enabledBody.jobs[0].poolGroupIds, [1, 3]);
  assert.equal(enabledBody.jobs[0].forcePriority, true);
  assert.equal(enabledBody.jobs[0].lastOperationType, "enable_pool");
  await stop();
  const enabledMeta = JSON.parse(await fs.readFile(path.join(root, "jobs", job.id, "job-meta.json"), "utf8"));
  assert.equal(enabledMeta.skip_pool, false);
  assert.deepEqual(enabledMeta.pool_group_ids, [1, 3]);
  assert.equal(enabledMeta.force_priority, true);
  await start();
  const restoredEnabled = (await page()).jobs.find(item => item.id === job.id);
  assert.equal(restoredEnabled.skipPool, false);
  assert.equal(restoredEnabled.localBatchColor, null);
  assert.deepEqual(restoredEnabled.poolGroupIds, [1, 3]);
  assert.equal(restoredEnabled.forcePriority, true);
  const afterRestartBatch = await post("/api/jobs/batch", { text: `rot-after@example.invalid----pass----${secret}`, skipPool: true });
  assert.equal(afterRestartBatch.status, 201);
  assert.equal((await afterRestartBatch.json()).jobs[0].localBatchColor, (batchColors[7] + 1) % 7, "color rotation must continue after restart");
  console.log("PASS: enable-pool validation, conversion, 7-color batch rotation, credential format, metadata persistence and restart recovery");
  console.log("PASS: batch opt-out and session-only web login, no OAuth import, private session persistence, mode conflicts, default sync, credential export and restart recovery");
} finally {
  await stop();
  await fs.rm(root, { recursive: true, force: true });
}
async function start() {
  child = spawn(process.execPath, [path.join(root, "src/console-server.mjs"), "--port", String(port)], { cwd: root, env: { ...process.env, ONBOARDING_OUTPUT_ROOT: path.join(root, "jobs"), ONBOARDING_PROTOCOL_SCRIPT: path.join(root, "protocol.mjs"), CREDENTIAL_ROOT: path.join(root, "credentials"), CREDENTIAL_KEY_FILE: path.join(root, "key"), CONSOLE_PASSWORD_FILE: path.join(root, "key"), PUBLIC_ORIGIN: "https://console.example.invalid" }, stdio: ["ignore", "pipe", "pipe"] });
  exit = new Promise(resolve => child.once("exit", resolve));
  child.stdout.on("data", chunk => { logs += chunk; });
  child.stderr.on("data", chunk => { logs += chunk; });
  await until(async () => {
    try {
      const response = await fetch(base + "/api/bootstrap");
      if (!response.ok) return false;
      headers = { "content-type": "application/json", "x-console-token": (await response.json()).token };
      return true;
    } catch { return false; }
  });
}
async function stop() {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  if (!await Promise.race([exit.then(() => true), delay(5000).then(() => false)])) { child.kill("SIGKILL"); await exit; throw new Error("Test server did not stop"); }
}
async function until(check) {
  for (let i = 0; i < 150; i++) { if (await check()) return; await delay(50); }
  throw new Error("Test timed out: " + logs + "\n" + JSON.stringify(await page().catch(() => null)));
}
function post(endpoint, body) { return fetch(base + endpoint, { method: "POST", headers, body: JSON.stringify(body) }); }
async function page() { return (await fetch(base + "/api/jobs", { headers })).json(); }
