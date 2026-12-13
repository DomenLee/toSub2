import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "tosub2-sms688-"));
const key = "test-sms688-private-key";
const keyFile = path.join(temporary, "sms688-api-key");
await fs.writeFile(keyFile, key, { mode: 0o600 });
let scenario = "success";
const leases = new Map();
const calls = [];
const sms = http.createServer((req, res) => {
  calls.push({ path: req.url, method: req.method, key: req.headers["idempotency-key"], at: Date.now() });
  assert.equal(req.headers.authorization, `Bearer ${key}`);
  res.setHeader("content-type", "application/json");
  if (req.method === "POST" && req.url === "/leases") {
    const jobId = `lease-${leases.size + 1}`;
    const lease = { job_id: jobId, status: "queued", phone: "", phone_ready: false, can_release: true, scenario, reads: 0 };
    leases.set(jobId, lease);
    res.writeHead(202);
    res.end(JSON.stringify({ lease }));
    return;
  }
  const lease = leases.get(req.url.split("/")[2]);
  assert.ok(lease);
  if (req.url.endsWith("/release")) {
    lease.status = "cancelled";
    res.writeHead(202);
  } else if (lease.status !== "cancelled") {
    lease.reads++;
    if (lease.scenario !== "cancel" && lease.reads >= 1) {
      lease.phone_ready = true;
      lease.phone = "+60123456789";
      lease.status = "waiting_code";
    }
    if (lease.scenario === "success" && lease.reads >= 3) {
      lease.status = "code_received";
      lease.sms_code = "654321";
    }
    if (lease.scenario === "rate" && lease.reads === 2) {
      res.writeHead(429, { "Retry-After": "1" });
      res.end('{}');
      return;
    }
    if (lease.scenario === "rate" && lease.reads >= 3) {
      lease.status = "code_received";
      lease.sms_code = "654321";
    }
    if (lease.scenario === "error" && lease.reads >= 2) lease.status = "error";
  }
  res.end(JSON.stringify({ lease }));
});
await new Promise(resolve => sms.listen(0, "127.0.0.1", resolve));
let child;
let childExit;
let logs = "";
let base;
let headers;
async function start(name, configured = true) {
  const portServer = net.createServer();
  await new Promise(resolve => portServer.listen(0, "127.0.0.1", resolve));
  const port = portServer.address().port;
  await new Promise(resolve => portServer.close(resolve));
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ["src/console-server.mjs", "--host", "127.0.0.1", "--port", String(port)], {
    cwd: root, env: {
      ...process.env, ONBOARDING_OUTPUT_ROOT: path.join(temporary, name),
      TOSUB2_MAC_CREDENTIAL_ROOT: path.join(temporary, "credentials"),
      ONBOARDING_PROTOCOL_SCRIPT: path.join(root, "test/mock-protocol-login.mjs"),
      TOSUB2_SMS_PROVIDER: "sms688", TOSUB2_SMS688_AUTO: "true", SMS688_API_KEY: "", SMS688_API_KEY_FILE: configured ? keyFile : path.join(temporary, "missing"),
      SMS688_API_BASE: `http://127.0.0.1:${sms.address().port}/`, SMS_POLL_INTERVAL_MS: "20", SMS_POLL_TIMEOUT_MS: "4000",
    }, stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", chunk => { logs += chunk; });
  child.stderr.on("data", chunk => { logs += chunk; });
  childExit = new Promise(resolve => child.once("exit", resolve));
  await until(async () => {
    try {
      const response = await fetch(`${base}/api/bootstrap`);
      if (!response.ok) return false;
      const data = await response.json();
      assert.equal(data.features.sms688Automatic, true);
      assert.ok(!JSON.stringify(data).includes(key));
      headers = { "content-type": "application/json", "x-console-token": data.token };
      return true;
    } catch { return false; }
  });
}
async function stop() {
  if (child?.exitCode === null) child.kill("SIGTERM");
  await childExit;
}
async function post(url, body = {}) {
  return fetch(base + url, { method: "POST", headers, body: JSON.stringify(body) });
}
async function create(email) {
  const response = await post("/api/jobs", { email });
  assert.equal(response.status, 201, await response.clone().text());
  return (await response.json()).job.id;
}
async function job(id, predicate) {
  let last;
  await until(async () => {
    const data = await (await fetch(`${base}/api/jobs`, { headers })).json();
    assert.ok(!JSON.stringify(data).includes(key));
    last = data.jobs.find(item => item.id === id);
    return last && predicate(last);
  }, () => JSON.stringify(last));
  return last;
}
async function until(predicate, detail = () => "") {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(25);
  }
  throw new Error(`SMS688 test timed out: ${detail()}\n${logs}`);
}
try {
  await start("automatic");
  const id = await create("sms-provider@example.com");
  const complete = await job(id, value => value.status === "completed");
  assert.equal(complete.currentPhone, "+60123456789");
  assert.equal(complete.smsStatus, "completed");
  assert.equal(leases.size, 1, "no browser input or sms-number call needed");
  assert.match(complete.logs || (await (await fetch(`${base}/api/jobs/${id}/logs`, { headers })).json()).logs, /获取短信验证码并自动提交/);

  scenario = "rate";
  const rateId = await create("luban@example.com");
  await job(rateId, value => value.status === "completed");
  const rateReads = calls.filter(call => call.path === "/leases/lease-2" && call.method === "GET");
  assert.ok(rateReads[2].at - rateReads[1].at >= 950, "Retry-After must delay the next poll");

  scenario = "cancel";
  const cancelId = await create("custom-sms@example.com");
  await until(() => leases.size === 3);
  const duplicate = await post(`/api/jobs/${cancelId}/sms-number`);
  assert.equal(duplicate.status, 409);
  const manual = await post(`/api/jobs/${cancelId}/input`, { action: "phone", value: "+60123456789" });
  assert.equal(manual.status, 409, "automatic mode rejects manual phone submission");
  assert.equal((await post(`/api/jobs/${cancelId}/cancel`)).status, 200);
  await until(() => leases.get("lease-3").status === "cancelled");
  await job(cancelId, value => value.status === "canceled");
  assert.equal(leases.size, 3);

  scenario = "error";
  const errorId = await create("manual-phone-automation@example.com");
  const failed = await job(errorId, value => value.smsStatus === "error");
  assert.match(failed.smsError, /租约已结束.*核对/);
  const requestsAtError = calls.length;
  await delay(100);
  assert.equal(calls.length, requestsAtError, "terminal SMS errors stop polling");
  assert.equal((await post(`/api/jobs/${errorId}/input`, { action: "phone_otp", value: "654321" })).status, 409);
  await stop();
  await start("unconfigured", false);
  const missingId = await create("sms-provider@example.com");
  const missing = await job(missingId, value => value.smsStatus === "error");
  assert.match(missing.smsError, /配置服务端 SMS688 API Key/);
  assert.equal(leases.size, 4, "missing credentials must not create a lease");
  assert.ok(!logs.includes(key));
  console.log("PASS: SMS688 explicitly enabled, automatic number/code submission, no manual input, rate-limit wait, duplicate protection, cancellation, terminal errors and missing-key guidance");
} finally {
  await stop();
  await new Promise(resolve => sms.close(resolve));
  await fs.rm(temporary, { recursive: true, force: true });
}
