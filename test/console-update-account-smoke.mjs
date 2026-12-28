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
const root = await fs.mkdtemp(path.join(os.tmpdir(), "tosub2-update-account-"));
const server = net.createServer();
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
await new Promise((resolve) => server.close(resolve));
const base = `http://127.0.0.1:${port}`;
let child;
let exit;
let headers;
let logs = "";

const oldEmail = "insects_rafters.8y@icloud.com";
const oldPassword = "OldPassword#123";
const oldSecret = "JBSWY3DPEHPK3PXP";
const oldMailUrl = "https://api.icmail.pro/api/free/v4/getcode?id=insects_rafters.8y@icloud.com";

const newEmail = "qualms_martens.9g@icloud.com";
const newPassword = "io#nTvS$o8WtY81n";
const newSecret = "XJKKECUQAUC3MPCEOFXSKG322BIYMPFF";
const newMailUrl = "https://api.icmail.pro/api/free/v4/getcode?id=qualms_martens.9g@icloud.com";
const otherEmail = "other@example.invalid";

try {
  await fs.cp(path.join(project, "src"), path.join(root, "src"), { recursive: true });
  for (const name of ["web", "node_modules"]) {
    await fs.symlink(path.join(project, name), path.join(root, name), "junction");
  }
  for (const name of ["security.mjs", "auth.mjs"]) {
    await fs.copyFile(path.join(project, "deploy/server", name), path.join(root, "src", name));
  }
  const entry = path.join(root, "src/console-server.mjs");
  const source = await fs.readFile(entry, "utf8");
  await fs.writeFile(entry, source.replace('from "./credential-store.mjs"', 'from "./security.mjs"'));
  await fs.writeFile(path.join(root, "key"), crypto.randomBytes(32).toString("hex"));
  await fs.writeFile(path.join(root, "protocol.mjs"), `import fs from "node:fs/promises";
const arg = name => process.argv[process.argv.indexOf(name) + 1];
const email = arg("--email");
await fs.writeFile(arg("--sub2api-out"), JSON.stringify({
  type: "sub2api-data",
  accounts: [{ name: email, platform: "openai", type: "oauth", credentials: { email, access_token: "FAKE_ACCESS", refresh_token: "FAKE_REFRESH", chatgpt_account_id: "fixture-workspace" } }],
}));
console.log("[ok] Saved sub2api import: " + arg("--sub2api-out"));
`);

  await start();
  const created = await post("/api/jobs/batch", {
    text: `${oldEmail}----${oldPassword}----${oldSecret}----${oldMailUrl}\n${otherEmail}----OtherPass123`,
    skipPool: true,
    proxyUrl: "http://127.0.0.1:8888",
  });
  assert.equal(created.status, 201);
  const createdJobs = (await created.json()).jobs;
  const target = createdJobs.find((item) => item.email === oldEmail);
  assert.ok(target);
  await until(async () => {
    const items = (await page()).jobs;
    return items.every((item) => item.status === "completed");
  });

  // Validation errors
  assert.equal((await post(`/api/jobs/${target.id}/update-account`, { email: "not-an-email" })).status, 400);
  assert.equal((await post(`/api/jobs/${target.id}/update-account`, { email: newEmail, totpSecret: "invalid-0189!" })).status, 400);
  assert.equal((await post(`/api/jobs/${target.id}/update-account`, { email: newEmail, mailApiUrl: "ftp://invalid.example/code" })).status, 400);
  assert.equal((await post(`/api/jobs/${target.id}/update-account`, { email: otherEmail })).status, 409);

  // Full update (email, password, 2FA, mailApiUrl)
  const updated = await post(`/api/jobs/${target.id}/update-account`, {
    email: newEmail,
    password: newPassword,
    totpSecret: ` ${newSecret.toLowerCase()} `,
    mailApiUrl: newMailUrl,
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.headers.get("cache-control"), "no-store");
  const updatedPayload = await updated.json();
  assert.equal(updatedPayload.emailChanged, true);
  assert.equal(updatedPayload.job.email, newEmail);
  assert.equal(updatedPayload.job.emailRenamedFrom, oldEmail);
  assert.equal(updatedPayload.job.hasTotpKey, true);
  assert.equal(updatedPayload.job.autoEmailOtp, true);

  // Credentials endpoint returns updated fields and preserves proxyUrl
  const credsRes = await post(`/api/jobs/${target.id}/credentials`, {});
  assert.equal(credsRes.status, 200);
  const creds = await credsRes.json();
  assert.equal(creds.email, newEmail);
  assert.equal(creds.emailRenamedFrom, oldEmail);
  assert.equal(creds.password, newPassword);
  assert.equal(creds.totpSecret, newSecret);
  assert.equal(creds.mailApiUrl, newMailUrl);
  assert.equal(creds.proxyUrl, "http://127.0.0.1:8888/");

  // Export reflects updated fields
  const exported = await post("/api/jobs/export-source", { ids: [target.id], format: "account", markExported: false });
  assert.equal(exported.status, 200);
  assert.equal((await exported.text()).trim(), `${newEmail}----${newPassword}----${newSecret}----${newMailUrl}`);

  // Logs must not leak password or 2FA secret
  const jobLogs = await (await fetch(`${base}/api/jobs/${target.id}/logs`, { headers })).json();
  assert.doesNotMatch(jobLogs.logs, new RegExp(newSecret));
  assert.equal(jobLogs.logs.includes(newPassword), false);

  // Restart server and verify persistence
  await stop();
  await start();
  const restartedPage = await page();
  const selectionItem = restartedPage.selection.find((item) => item.id === target.id);
  assert.equal(selectionItem?.canChangeEmail, true);
  assert.equal(selectionItem?.emailRenamedFrom, oldEmail);
  const afterRestart = await (await post(`/api/jobs/${target.id}/credentials`, {})).json();
  assert.equal(afterRestart.email, newEmail);
  assert.equal(afterRestart.password, newPassword);
  assert.equal(afterRestart.totpSecret, newSecret);
  assert.equal(afterRestart.mailApiUrl, newMailUrl);
  assert.equal(afterRestart.proxyUrl, "http://127.0.0.1:8888/");

  // Clearing optional fields
  const cleared = await post(`/api/jobs/${target.id}/update-account`, {
    email: newEmail,
    password: "",
    totpSecret: "",
    mailApiUrl: "",
  });
  assert.equal(cleared.status, 200);
  const clearedJob = (await cleared.json()).job;
  assert.equal(clearedJob.loginMode, "email_otp");
  assert.equal(clearedJob.hasTotpKey, false);
  assert.equal(clearedJob.autoEmailOtp, false);
  const clearedCreds = await (await post(`/api/jobs/${target.id}/credentials`, {})).json();
  assert.equal(clearedCreds.password, "");
  assert.equal(clearedCreds.totpSecret, "");
  assert.equal(clearedCreds.mailApiUrl, "");

  console.log("PASS: update-account validates input, updates email/password/2FA/mailApiUrl, preserves proxy, redacts logs, and persists across restart");
} catch (error) {
  console.error(logs);
  throw error;
} finally {
  await stop();
  await fs.rm(root, { recursive: true, force: true });
}

async function start() {
  child = spawn(process.execPath, [path.join(root, "src/console-server.mjs"), "--port", String(port)], {
    cwd: root,
    env: {
      ...process.env,
      ONBOARDING_OUTPUT_ROOT: path.join(root, "jobs"),
      ONBOARDING_PROTOCOL_SCRIPT: path.join(root, "protocol.mjs"),
      CREDENTIAL_ROOT: path.join(root, "credentials"),
      CREDENTIAL_KEY_FILE: path.join(root, "key"),
      CONSOLE_PASSWORD_FILE: path.join(root, "key"),
      PUBLIC_ORIGIN: "https://console.example.invalid",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => { logs += chunk; });
  child.stderr.on("data", (chunk) => { logs += chunk; });
  exit = new Promise((resolve) => child.once("exit", resolve));
  const bootstrap = await until(async () => {
    try {
      const response = await fetch(`${base}/api/bootstrap`);
      return response.ok ? response.json() : null;
    } catch { return null; }
  });
  headers = { "content-type": "application/json", "x-console-token": bootstrap.token, origin: base };
}

async function stop() {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([exit, delay(5000)]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

function post(endpoint, body) {
  return fetch(`${base}${endpoint}`, { method: "POST", headers, body: JSON.stringify(body) });
}

async function page() {
  return (await fetch(`${base}/api/jobs?page=1`, { headers })).json();
}

async function until(check) {
  for (let attempt = 0; attempt < 250; attempt++) {
    const result = await check();
    if (result) return result;
    await delay(40);
  }
  throw new Error("timeout waiting for condition");
}
