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
  assert.equal((await exported.text()).trim(), `登录账号：${email}；密码：${password}；2FA密钥：${secret}；查询邮件：${mailUrl}`);
  const legacy = await post("/api/jobs/export-source", { ids: [job.id] });
  assert.equal((await legacy.text()).trim(), `${email}----${password}----${mailUrl}----${secret}`);
  const conflict = await post("/api/jobs/batch", { text: `${email}----${password}` });
  assert.equal(conflict.status, 409);
  assert.match((await conflict.json()).error, /local@example.invalid.*模式不同.*移除/);
  const invalid = await post("/api/jobs/batch", { text: "invalid@example.invalid", skipPool: "true" });
  assert.equal(invalid.status, 400);
  const regular = await post("/api/jobs/batch", { text: "regular@example.invalid" });
  assert.equal((await regular.json()).jobs[0].skipPool, false);
  const sessionCreated = await post("/api/jobs/batch", { text: sessionEmail, sessionOnly: true });
  assert.equal(sessionCreated.status, 201);
  const sessionJob = (await sessionCreated.json()).jobs[0];
  assert.equal(sessionJob.sessionOnly, true);
  assert.equal(sessionJob.skipPool, true, "session-only mode must force no-pool locally");
  assert.equal(sessionJob.canDownload, false, "session-only mode must not create OAuth import output");
  await until(async () => (await page()).jobs.find(item => item.id === sessionJob.id)?.sessionReady === true);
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
  const download = await post("/api/jobs/download-batch", { ids: [job.id] });
  assert.equal(download.status, 200, "local-only task must retain authorization download");
  await until(async () => (await page()).jobs.every(item => item.status === "completed"));
  await stop();
  const meta = JSON.parse(await fs.readFile(path.join(root, "jobs", job.id, "job-meta.json"), "utf8"));
  assert.equal(meta.skip_pool, true);
  await start();
  const restored = (await page()).jobs.find(item => item.id === job.id);
  assert.equal(restored.skipPool, true);
  assert.equal(restored.autoRepairEligible, false);
  assert.equal(restored.canDownload, true);
  const restoredSession = (await page()).jobs.find(item => item.id === sessionJob.id);
  assert.equal(restoredSession.sessionOnly, true);
  assert.equal(restoredSession.sessionReady, true);
  assert.equal(restoredSession.canDownload, false);
  const afterRestart = await post("/api/jobs/export-source", { ids: [job.id], format: "credentials" });
  assert.equal((await afterRestart.text()).trim(), `登录账号：${email}；密码：${password}；2FA密钥：${secret}；查询邮件：${mailUrl}`);
  await post("/api/mail-request-config", { config: { method: "POST", url: mailUrl, headers: {} } });
  result = await post("/api/jobs", { email, password, totpSecret: secret, mailRequestBody: '{"mailbox_id":"fixture"}' });
  assert.equal(result.status, 200);
  const postExport = await post("/api/jobs/export-source", { ids: [job.id], format: "credentials" });
  assert.match(await postExport.text(), /查询邮件：https:\/\/mail.example.invalid\/query；取码请求体：\{"mailbox_id":"fixture"\}/);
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
  throw new Error("Test timed out: " + logs + "\n" + JSON.stringify(await page()));
}
function post(endpoint, body) { return fetch(base + endpoint, { method: "POST", headers, body: JSON.stringify(body) }); }
async function page() { return (await fetch(base + "/api/jobs", { headers })).json(); }
