import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "tosub2-gptplusch-"));
await fs.writeFile(path.join(temporary, "key"), crypto.randomBytes(32).toString("hex"), { mode: 0o600 });
const calls = [];
const cards = new Map();
const secrets = [];
let logs = "";
let child;
let childExit;
let base;
let headers;
let releaseRedeem;
const waiting = { status: "WAITING_SMS", phone: "+60123456789", code: "", queryFailed: false };
const sms = http.createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  assert.equal(req.method, "POST");
  const action = req.url.slice(1);
  calls.push({ action, body, at: Date.now() });
  res.setHeader("content-type", "application/json");
  if (action === "redeem") {
    if (body.code === "fixture-unknown") { req.socket.destroy(); return; }
    if (/STOCK/.test(body.code) && (body.code.includes("CANCEL") || calls.filter(call => call.body.code === body.code).length === 1)) {
      res.statusCode = 503;
      res.end(JSON.stringify({ code: "SMS_NO_AVAILABLE_NUMBERS" }));
      return;
    }
    const ticket = `private-ticket-${cards.size + 1}`;
    const direct = body.code.startsWith("CS-");
    const card = { ticket, cdk: body.code, direct, attempt: 1, phone: /NO-NUMBER/.test(body.code) ? "" : waiting.phone, reads: 0, status: /NO-NUMBER/.test(body.code) ? "FAILED" : (direct ? "WAITING_SMS" : "READY") };
    cards.set(ticket, card);
    secrets.push(body.code, ticket);
    if (body.code === "fixture-cancel-pending") await new Promise(resolve => { releaseRedeem = resolve; });
    res.end(JSON.stringify({ ticket, business: "OpenAI", ...(direct ? { mode: "direct", activation: { ...waiting, attempt: 1 } } : {}) }));
    return;
  }
  const card = cards.get(body.ticket);
  assert.ok(card, "all follow-up calls must use the same redeemed ticket");
  if (action === "start") {
    assert.equal(card.direct, false, "CS must not start separately");
    if (card.status === "CANCELLED" || card.status === "CODE_RECEIVED") {
      card.attempt++;
      card.phone = /scrap-bad/.test(card.cdk) ? `+6019999999${card.attempt - 1}` : "+60199999999";
      card.reads = 0;
    }
    card.status = "WAITING_SMS";
  } else if (action === "switch") {
    assert.equal(body.expectedPhone, card.phone);
    assert.equal(body.expectedAttempt, card.attempt);
    assert.match(card.cdk, /SWITCH/);
    card.attempt++;
    card.phone = /MULTI-SWITCH/.test(card.cdk) ? `+6019999999${card.attempt - 1}` : "+60199999999";
    card.reads = 0;
    card.status = "WAITING_SMS";
  } else if (action === "cancel") {
    assert.equal(card.direct, false, "CS has no cancel API");
    card.status = "CANCELLED";
  } else {
    assert.equal(action, "status");
    if (/outage/.test(card.cdk) && !card.outage) {
      card.outage = true;
      res.statusCode = 502;
      res.end(JSON.stringify({ code: "SMS_RESULT_UNKNOWN" }));
      return;
    }
    if (card.status === "WAITING_SMS") {
      card.reads++;
      if (/SWITCH/.test(card.cdk) && !/MULTI-SWITCH/.test(card.cdk) && card.attempt === 1 && card.reads >= 2) card.status = "FAILED";
      else if (/expired/i.test(card.cdk) && card.reads >= 2) card.status = "EXPIRED";
      else if (/scrap-bad-timeout|EXHAUST-MANUAL/.test(card.cdk)) {
        // Keep waiting until timeout / exhausted switch triggers scrap
      }
      else if (/MULTI-SWITCH/.test(card.cdk)) {
        if (card.attempt >= 4 && card.reads >= 2) card.status = "CODE_RECEIVED";
      }
      else if (!/cancel|expired/i.test(card.cdk) && !(/timeout|send-failure/.test(card.cdk) && card.attempt === 1) && card.reads >= 2) card.status = "CODE_RECEIVED";
    }
  }
  res.end(JSON.stringify({ ...waiting, phone: card.phone, status: card.status, code: card.status === "CODE_RECEIVED" ? "654321" : "", ...(card.direct ? { mode: "direct", attempt: card.attempt, canSwitch: /EXHAUST-MANUAL/.test(card.cdk) ? false : /MULTI-SWITCH/.test(card.cdk) ? ["WAITING_SMS", "FAILED"].includes(card.status) : card.status === "FAILED", remainingSwitches: /EXHAUST-MANUAL|NO-NUMBER/.test(card.cdk) ? 0 : /MULTI-SWITCH/.test(card.cdk) ? 5 : 2 } : {}) }));
});
await new Promise(resolve => sms.listen(0, "127.0.0.1", resolve));

async function until(check, detail = () => "") {
  const deadline = Date.now() + 50000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(25);
  }
  throw new Error(`gptplusch console timed out: ${detail()}\n${logs}`);
}
async function start(legacyAutomatic = "") {
  const portServer = net.createServer();
  await new Promise(resolve => portServer.listen(0, "127.0.0.1", resolve));
  const port = portServer.address().port;
  await new Promise(resolve => portServer.close(resolve));
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ["src/console-server.mjs", "--port", String(port)], {
    cwd: root, env: {
      ...process.env, TOSUB2_SMS_PROVIDER: "", TOSUB2_SMS688_AUTO: legacyAutomatic,
      ONBOARDING_OUTPUT_ROOT: path.join(temporary, "jobs"),
      CREDENTIAL_KEY_FILE: path.join(temporary, "key"),
      TOSUB2_MAC_CREDENTIAL_ROOT: path.join(temporary, "credentials"),
      ONBOARDING_PROTOCOL_SCRIPT: path.join(root, "test/mock-gptplusch-protocol.mjs"),
      GPTPLUSCH_SMS_API_BASE: `http://127.0.0.1:${sms.address().port}/`,
      GPTPLUSCH_CS_SWITCH_COOLDOWN_MS: "150",
      SMS_POLL_INTERVAL_MS: "20", SMS_POLL_TIMEOUT_MS: "12000",
    }, stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", value => { logs += value; });
  child.stderr.on("data", value => { logs += value; });
  childExit = new Promise(resolve => child.once("exit", resolve));
  await until(async () => {
    const response = await fetch(`${base}/api/bootstrap`).catch(() => null);
    if (!response?.ok) return false;
    const data = await response.json();
    assert.equal(data.features.gptpluschSmsAutomatic, true);
    assert.equal(data.features.sms688Automatic, false);
    headers = { "content-type": "application/json", "x-console-token": data.token };
    return true;
  });
}
async function stop() {
  releaseRedeem?.();
  if (child?.exitCode === null) child.kill("SIGTERM");
  await childExit;
}
const post = (url, body = {}) => fetch(base + url, { method: "POST", headers, body: JSON.stringify(body) });
async function job(id, check) {
  let last;
  await until(async () => {
    const text = await (await fetch(`${base}/api/jobs`, { headers })).text();
    secrets.forEach(secret => assert.ok(!text.includes(secret), "public state must not expose CDK or ticket"));
    last = JSON.parse(text).jobs.find(value => value.id === id);
    return last && check(last);
  }, () => JSON.stringify(last));
  return last;
}
async function create(name, automatic = false) {
  const response = await post("/api/jobs", { email: `${name}@example.invalid` });
  assert.equal(response.status, 201, await response.clone().text());
  const id = (await response.json()).job.id;
  await job(id, value => automatic || (value.status === "phone" && value.smsStatus === "pool_empty"));
  return id;
}
async function submit(id, cdk) {
  const response = await post(`/api/jobs/${id}/sms-number`, { cdk });
  assert.equal(response.status, 202, await response.clone().text());
}
try {
  await start();
  const normal = await create("normal");
  assert.equal(calls.length, 0, "no automatic paid request before CDK submission");
  assert.equal((await post(`/api/jobs/${normal}/sms-number`, { cdk: "" })).status, 400);
  assert.equal((await fetch(`${base}/api/jobs/${normal}/sms-number`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cdk: "fixture-normal" }) })).status, 403);
  await submit(normal, "fixture-normal");
  const complete = await job(normal, value => value.status === "completed");
  assert.equal(complete.smsProviderName, "自动接码");
  assert.equal(complete.currentPhone, waiting.phone);
  assert.equal(complete.smsStatus, "completed");
  const normalPolls = calls.filter(call => call.action === "status");
  assert.ok(normalPolls.at(-1).at - normalPolls.at(-2).at >= 4900, "normal polling respects the provider interval");

  const direct = await create("direct");
  await submit(direct, "cs-fixture-direct");
  await job(direct, value => value.status === "completed");
  assert.equal(calls.filter(call => call.action === "start").length, 1);

  const pending = await create("pending");
  await submit(pending, "fixture-cancel-pending");
  await until(() => Boolean(releaseRedeem));
  assert.equal((await post(`/api/jobs/${pending}/sms-number`, { cdk: "fixture-second" })).status, 409);
  assert.equal((await post(`/api/jobs/${pending}/input`, { action: "phone", value: waiting.phone })).status, 409);
  assert.equal((await post(`/api/jobs/${pending}/cancel`)).status, 200);
  releaseRedeem();
  await until(() => calls.some(call => call.action === "status" && cards.get(call.body.ticket)?.cdk === "fixture-cancel-pending"));
  await job(pending, value => value.status === "canceled" && !value.currentPhone);

  const cancel = await create("cancel");
  await submit(cancel, "CS-fixture-cancel");
  await job(cancel, value => value.status === "phone_otp");
  assert.equal((await post(`/api/jobs/${cancel}/cancel`)).status, 200);
  await job(cancel, value => value.status === "canceled" && /CS.*不支持单独释放/.test(value.smsError));

  const expired = await create("expired");
  await submit(expired, "fixture-expired");
  await job(expired, value => value.smsStatus === "error" && /EXPIRED/.test(value.smsError));
  assert.equal((await post(`/api/jobs/${expired}/input`, { action: "phone_otp", value: "654321" })).status, 409);
  await post(`/api/jobs/${expired}/cancel`);

  const uncertain = await create("uncertain");
  await submit(uncertain, "fixture-unknown");
  await job(uncertain, value => value.smsStatus === "retrying" && value.smsSessionRetained);
  assert.equal((await post(`/api/jobs/${uncertain}/sms-number`, { cdk: "fixture-unknown" })).status, 409);
  assert.equal(calls.filter(call => call.body.code === "fixture-unknown").length, 1, "unknown redemption must not be repeated");
  await post(`/api/jobs/${uncertain}/cancel`);

  const stock = await create("stock");
  await submit(stock, "CS-FIXTURE-STOCK");
  const stockWait = await job(stock, value => value.smsStatus === "waiting_stock");
  assert.ok(stockWait.smsNextRetryAt > Date.now());
  assert.equal((await post(`/api/jobs/${stock}/sms-number`, { cdk: "CS-OTHER" })).status, 409);
  await job(stock, value => value.status === "completed");
  const stockCalls = calls.filter(call => call.body.code === "CS-FIXTURE-STOCK");
  assert.equal(stockCalls.length, 2);
  assert.ok(stockCalls[1].at - stockCalls[0].at >= 29900);

  const stockCancel = await create("stock-cancel");
  await submit(stockCancel, "CS-FIXTURE-STOCK-CANCEL");
  await job(stockCancel, value => value.smsStatus === "waiting_stock");
  await post(`/api/jobs/${stockCancel}/cancel`);

  const switchJob = await create("switch");
  await submit(switchJob, "CS-FIXTURE-SWITCH");
  const changed = await job(switchJob, value => value.status === "completed");
  assert.equal(changed.currentPhone, "+60199999999");
  assert.equal(calls.filter(call => call.body.code === "CS-FIXTURE-SWITCH").length, 1);
  assert.equal(calls.filter(call => call.action === "switch").length, 1);

  for (const name of ["timeout", "send-failure", "outage", "otp-invalid"]) {
    const id = await create(name);
    const cdk = `openai-fixture-${name}`;
    await submit(id, cdk);
    if (name === "outage") {
      const retry = await job(id, value => value.smsStatus === "retrying");
      assert.equal(retry.smsSessionRetained, true);
      assert.ok(retry.smsNextRetryAt > Date.now() + 25000);
      assert.equal((await post(`/api/jobs/${id}/sms-number`, { cdk: "new-card" })).status, 409);
    }
    const result = await job(id, value => value.status === "completed");
    assert.equal(result.currentPhone, name === "outage" ? waiting.phone : "+60199999999");
    assert.equal(calls.filter(call => call.body.code === cdk).length, 1);
    const ticket = [...cards.values()].find(card => card.cdk === cdk).ticket;
    const actions = calls.filter(call => call.body.ticket === ticket).map(call => call.action);
    assert.equal(actions.filter(action => action === "cancel").length, name === "outage" || name === "otp-invalid" ? 0 : 1);
    if (name === "otp-invalid") assert.equal(actions.filter(action => action === "start").length, 2);
  }

  const poolJob = await create("pool");
  assert.equal((await fetch(base + "/api/sms-pool")).status, 403);
  const imported = await post("/api/sms-pool/import", { text: "CS-FIXTURE-POOL\nCS-FIXTURE-POOL-NEXT" });
  assert.equal(imported.status, 200);
  await job(poolJob, value => value.status === "completed");
  const nextPoolJob = await create("pool-next", true);
  await job(nextPoolJob, value => value.status === "completed");
  const summary = await (await fetch(base + "/api/sms-pool", { headers })).json();
  assert.equal(summary.available, 0);
  assert.deepEqual(summary.items.map(item => item.status), ["used", "used"]);
  assert.deepEqual(summary.items.map(item => item.cdk), ["CS-FIXTURE-POOL", "CS-FIXTURE-POOL-NEXT"]);
  assert.ok(!(await fs.readFile(path.join(temporary, "jobs/sms-pool.enc"), "utf8")).includes("CS-FIXTURE"));
  assert.equal(calls.filter(call => call.body.code === "CS-FIXTURE-STOCK-CANCEL").length, 1);

  assert.equal((await fetch(base + "/api/sms-pool/extract", { method: "POST", body: JSON.stringify({ count: 1 }) })).status, 403);
  const extractImport = await post("/api/sms-pool/import", { text: "CS-EXTRACT-1\nCS-EXTRACT-2" });
  assert.equal(extractImport.status, 200);
  const extractedResp = await fetch(base + "/api/sms-pool/extract", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ count: 1, mode: "mark_used" }),
  });
  assert.equal(extractedResp.status, 200);
  assert.equal(extractedResp.headers.get("cache-control"), "no-store");
  const extractedData = await extractedResp.json();
  assert.deepEqual(extractedData.extracted, ["CS-EXTRACT-1"]);
  assert.equal(extractedData.available, 1);
  assert.equal(extractedData.items.find(item => item.cdk === "CS-EXTRACT-1").email, "手动提取");
  const tooMany = await post("/api/sms-pool/extract", { count: 2, mode: "mark_used" });
  assert.equal(tooMany.status, 400);
  const removedResp = await post("/api/sms-pool/extract", { count: 1, mode: "remove" });
  assert.equal(removedResp.status, 200);
  const removedData = await removedResp.json();
  assert.deepEqual(removedData.extracted, ["CS-EXTRACT-2"]);
  assert.equal(removedData.available, 0);

  // 2 switches = 3 failed acquisitions -> mark CDK scrapped & automatically switch to next pool CDK
  const scrapSendImport = await post("/api/sms-pool/import", { text: "openai-scrap-bad-send\nopenai-scrap-good-send" });
  assert.equal(scrapSendImport.status, 200);
  const scrapSendJob = await create("scrap-send", true);
  await job(scrapSendJob, value => value.status === "completed");
  const scrapSendTicket = [...cards.values()].find(card => card.cdk === "openai-scrap-bad-send").ticket;
  const scrapSendStarts = calls.filter(call => call.body.ticket === scrapSendTicket && call.action === "start");
  assert.equal(scrapSendStarts.length, 3, "scrapped CDK must stop after 3 acquisitions (2 switches)");
  const scrapSendPool = await (await fetch(base + "/api/sms-pool", { headers })).json();
  assert.equal(scrapSendPool.items.find(item => item.cdk === "openai-scrap-bad-send").status, "scrapped");
  assert.equal(scrapSendPool.items.find(item => item.cdk === "openai-scrap-good-send").status, "used");

  const scrapTimeoutImport = await post("/api/sms-pool/import", { text: "openai-scrap-bad-timeout\nopenai-scrap-ok-2" });
  assert.equal(scrapTimeoutImport.status, 200);
  const scrapTimeoutJob = await create("scrap-timeout", true);
  await job(scrapTimeoutJob, value => value.status === "completed");
  const scrapTimeoutTicket = [...cards.values()].find(card => card.cdk === "openai-scrap-bad-timeout").ticket;
  const scrapTimeoutStarts = calls.filter(call => call.body.ticket === scrapTimeoutTicket && call.action === "start");
  assert.equal(scrapTimeoutStarts.length, 3, "timed-out CDK must stop after 3 acquisitions (2 switches)");
  const scrapTimeoutPool = await (await fetch(base + "/api/sms-pool", { headers })).json();
  assert.equal(scrapTimeoutPool.items.find(item => item.cdk === "openai-scrap-bad-timeout").status, "scrapped");
  assert.equal(scrapTimeoutPool.items.find(item => item.cdk === "openai-scrap-ok-2").status, "used");

  // CS-prefixed CDK is NOT capped at 2 switches and stays on the same card
  const csMultiImport = await post("/api/sms-pool/import", { text: "CS-MULTI-SWITCH\nCS-MULTI-BACKUP" });
  assert.equal(csMultiImport.status, 200);
  const csMultiJob = await create("cs-multi-switch", true);
  const csMultiDone = await job(csMultiJob, value => value.status === "completed");
  assert.equal(csMultiDone.currentPhone, "+60199999993");
  assert.equal(csMultiDone.smsAttempt, 4);
  assert.equal(csMultiDone.smsRemainingSwitches, 5);
  const csMultiTicket = [...cards.values()].find(card => card.cdk === "CS-MULTI-SWITCH").ticket;
  const csMultiSwitches = calls.filter(call => call.body.ticket === csMultiTicket && call.action === "switch");
  assert.equal(csMultiSwitches.length, 3);
  assert.ok(csMultiSwitches[1].at - csMultiSwitches[0].at >= 120, "CS switches must respect fixed cooldown");
  assert.ok(csMultiSwitches[2].at - csMultiSwitches[1].at >= 120, "CS switches must respect fixed cooldown");
  const csMultiPool = await (await fetch(base + "/api/sms-pool", { headers })).json();
  assert.equal(csMultiPool.items.find(item => item.cdk === "CS-MULTI-SWITCH").status, "used");
  const csMultiBackup = csMultiPool.items.find(item => item.cdk === "CS-MULTI-BACKUP");
  assert.equal(csMultiBackup.status, "available");
  assert.equal((await post("/api/sms-pool/delete", { ids: [csMultiBackup.id] })).status, 200);

  // Manually pasted CS- CDK (not in pool) runs out of switches -> auto-imported to pool as scrapped, then continues with next CDK
  const csExhaustJob = await create("cs-exhaust");
  await submit(csExhaustJob, "CS-EXHAUST-MANUAL");
  await job(csExhaustJob, value => value.status === "phone" && value.smsStatus === "pool_empty");
  const csExhaustPoolBefore = await (await fetch(base + "/api/sms-pool", { headers })).json();
  const csExhaustItem = csExhaustPoolBefore.items.find(item => item.cdk === "CS-EXHAUST-MANUAL");
  assert.ok(csExhaustItem, "manually pasted scrapped CS CDK must be auto-imported into pool");
  assert.equal(csExhaustItem.status, "scrapped");
  assert.equal(csExhaustItem.email, "cs-exhaust@example.invalid");
  assert.equal((await post("/api/sms-pool/import", { text: "CS-EXHAUST-NEXT" })).status, 200);
  await job(csExhaustJob, value => value.status === "completed");
  const csExhaustPoolAfter = await (await fetch(base + "/api/sms-pool", { headers })).json();
  assert.equal(csExhaustPoolAfter.items.find(item => item.cdk === "CS-EXHAUST-NEXT").status, "used");

  // CS- CDK fails to obtain a number (FAILED / empty phone) -> marked scrapped & immediately replaced with next pool CDK
  assert.equal((await post("/api/sms-pool/import", { text: "CS-NO-NUMBER\nCS-GOT-NUMBER" })).status, 200);
  const csNoNumJob = await create("cs-no-num", true);
  await job(csNoNumJob, value => value.status === "completed");
  const csNoNumPool = await (await fetch(base + "/api/sms-pool", { headers })).json();
  assert.equal(csNoNumPool.items.find(item => item.cdk === "CS-NO-NUMBER").status, "scrapped");
  assert.equal(csNoNumPool.items.find(item => item.cdk === "CS-GOT-NUMBER").status, "used");

  await stop();
  await start("true");
  const duplicate = await create("duplicate");
  await submit(duplicate, "fixture-normal");
  await job(duplicate, value => value.smsStatus === "error" && /已提交过/.test(value.smsError));
  assert.equal(calls.filter(call => call.body.code === "fixture-normal").length, 1, "restart preserves card claims");
  await post(`/api/jobs/${duplicate}/cancel`);
  for (const file of await fs.readdir(path.join(temporary, "jobs"), { recursive: true })) {
    if (!file.endsWith(".json")) continue;
    const text = await fs.readFile(path.join(temporary, "jobs", file), "utf8");
    secrets.forEach(secret => assert.ok(!text.includes(secret), `secret leaked to ${file}`));
  }
  secrets.forEach(secret => assert.ok(!logs.includes(secret)));
  console.log("PASS: pool auto claim/import wake-up, 30s stock retry/cancel, same-ticket switch, gptplusch default, authenticated CDK input, automatic binding, CS compatibility, cancellation, terminal errors, redaction and restart duplicate protection");
} finally {
  await stop();
  await new Promise(resolve => sms.close(resolve));
  await fs.rm(temporary, { recursive: true, force: true });
}
