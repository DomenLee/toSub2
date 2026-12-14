import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { claimGptpluschCdk, createGptpluschSmsClient, normalizeGptpluschCdk } from "../src/gptplusch-sms.mjs";
import { createSmsProvider } from "../src/sms-providers.mjs";

const cdk = "fixture-private-cdk";
const ticket = "fixture-private-ticket";
const ready = { status: "READY", phone: "", code: "", queryFailed: false };
const waiting = { status: "WAITING_SMS", phone: "+60123456789", code: "", queryFailed: false };
const received = { ...waiting, status: "CODE_RECEIVED", code: "654321" };
const redeem = { ticket, business: "OpenAI", tail: "-cdk" };
function mock(steps, options = {}) {
  const calls = [];
  const client = createGptpluschSmsClient({
    cdk, pollIntervalMs: 1, phoneTimeoutMs: 50, ...options,
    fetchImpl: async (url, init) => {
      const action = url.pathname.split("/").at(-1);
      const step = steps.shift();
      calls.push(action);
      assert.ok(step, `unexpected ${action}`);
      assert.equal(action, step[0]);
      assert.equal(url.origin, "https://api.gptplusch.store");
      assert.equal(url.search, "");
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "error");
      assert.deepEqual(JSON.parse(init.body), action === "redeem" ? { code: options.cdk?.toUpperCase() || cdk } : { ticket });
      if (step[1] instanceof Error) throw step[1];
      return new Response(JSON.stringify(step[1]), { status: step[2] || 200, headers: step[3] || {} });
    },
  });
  return { client, calls, done: () => assert.equal(steps.length, 0) };
}

assert.equal(normalizeGptpluschCdk(" cs-abcd "), "CS-ABCD");
for (const value of ["", "bad key", "https://invalid", "a".repeat(129)]) assert.throws(() => normalizeGptpluschCdk(value), /有效/);
const flow = mock([["redeem", redeem], ["status", ready], ["start", waiting], ["status", waiting], ["status", received]]);
const order = await flow.client.getNumber();
assert.equal(order.number, waiting.phone);
assert.ok(!order.requestId.includes(ticket));
assert.deepEqual(await flow.client.getSms(order.requestId), { status: "waiting" });
assert.deepEqual(await flow.client.getSms(order.requestId), { status: "received", code: "654321" });
await flow.client.complete(order.requestId);
assert.equal(await flow.client.release(order.requestId), true);
await assert.rejects(() => flow.client.getNumber(), /已提交过/);
flow.done();

const direct = mock([["redeem", { ...redeem, mode: "direct", activation: { ...waiting, attempt: 1 } }],
  ["status", { ...waiting, mode: "direct", attempt: 1 }], ["status", { ...received, attempt: 1 }]], { cdk: "cs-fixture" });
const directOrder = await direct.client.getNumber();
assert.equal((await direct.client.getSms(directOrder.requestId)).code, "654321");
assert.ok(!direct.calls.includes("start"));
direct.done();

const recovered = mock([["redeem", redeem], ["status", ready], ["start", new Error(cdk)], ["status", waiting]]);
assert.equal((await recovered.client.getNumber()).number, waiting.phone);
assert.equal(recovered.calls.filter(action => action === "start").length, 1);
recovered.done();

const resume = mock([["redeem", redeem], ["status", waiting]]);
await resume.client.getNumber();
resume.done();

for (const state of [received, { ...waiting, phone: "bad" }, { ...waiting, status: "EXPIRED" }]) {
  const stale = mock([["redeem", redeem], ["status", state], ["status", received]]);
  await assert.rejects(() => stale.client.getNumber(), /已有验证码|格式无效|已结束/);
  stale.done();
}
const wrongBusiness = mock([["redeem", { ...redeem, business: "Google" }], ["status", ready]]);
await assert.rejects(() => wrongBusiness.client.getNumber(), /不是 OpenAI/);
wrongBusiness.done();

for (const state of [{ ...received, phone: "+60199999999" }, { ...received, code: "12345" }, { ...waiting, status: "FAILED" }]) {
  const bad = mock([["redeem", redeem], ["status", waiting], ["status", state]]);
  const badOrder = await bad.client.getNumber();
  await assert.rejects(() => bad.client.getSms(badOrder.requestId), error => error.terminal);
  bad.done();
}
const swapped = mock([["redeem", { ...redeem, mode: "direct" }], ["status", { ...waiting, attempt: 1 }],
  ["status", { ...received, attempt: 2 }]], { cdk: "CS-FIXTURE" });
const swapOrder = await swapped.client.getNumber();
await assert.rejects(() => swapped.client.getSms(swapOrder.requestId), /轮次已变化/);
swapped.done();

const limited = mock([["redeem", redeem], ["status", waiting], ["status", { message: ticket }, 429, { "Retry-After": "7" }]]);
const limitedOrder = await limited.client.getNumber();
await assert.rejects(() => limited.client.getSms(limitedOrder.requestId), error => !error.terminal && error.retryAfterMs === 7000 && !error.message.includes(ticket));
limited.done();
const uncertain = mock([["redeem", new Error(cdk)]]);
await assert.rejects(() => uncertain.client.getNumber(), error => /未确认/.test(error.message) && !error.message.includes(cdk));
await assert.rejects(() => uncertain.client.getNumber(), /已提交过/);
uncertain.done();

const trace = "11111111-1111-4111-8111-111111111111";
for (const [code, status, expected] of [
  ["SMS_RESULT_UNKNOWN", 502, /结果未确认.*勿重复提交/],
  ["SMS_UNAVAILABLE", 503, /服务暂时繁忙/],
  ["__proto__", 502, /结果未确认/],
]) {
  const failed = mock([["redeem", { code, message: `${cdk} ${ticket}`, requestId: trace }, status]]);
  await assert.rejects(() => failed.client.getNumber(), error => {
    assert.match(error.message, expected);
    assert.ok(error.message.includes(`排查编号：${trace}`));
    assert.ok(!error.message.includes(cdk) && !error.message.includes(ticket));
    return true;
  });
  await assert.rejects(() => failed.client.getNumber(), /已提交过/);
  assert.deepEqual(failed.calls, ["redeem"]);
  failed.done();
}
const badTrace = mock([["redeem", { code: "SMS_RESULT_UNKNOWN", requestId: cdk }, 502, { "x-request-id": ticket }]]);
await assert.rejects(() => badTrace.client.getNumber(), error => !/排查编号/.test(error.message) && !error.message.includes(cdk) && !error.message.includes(ticket));
badTrace.done();
const gateway = createGptpluschSmsClient({ cdk, fetchImpl: async () => new Response("private gateway error", {
  status: 502, headers: { "x-request-id": trace },
}) });
await assert.rejects(() => gateway.getNumber(), error => /结果未确认.*HTTP 502.*勿重复提交.*排查编号/.test(error.message) && !/private/.test(error.message));

const cancelled = mock([["redeem", redeem], ["status", waiting], ["status", waiting], ["cancel", { ...waiting, status: "CANCELLED" }]]);
const cancelOrder = await cancelled.client.getNumber();
cancelled.client.cancel();
assert.equal(await cancelled.client.release(cancelOrder.requestId), true);
cancelled.done();
const pending = mock([["redeem", redeem], ["status", waiting], ["status", waiting], ["cancel", { ...waiting, status: "CANCEL_PENDING" }]]);
const pendingOrder = await pending.client.getNumber();
await assert.rejects(() => pending.client.release(pendingOrder.requestId), /尚未确认/);
pending.done();
const csCancel = mock([["redeem", { ...redeem, mode: "direct" }], ["status", { ...waiting, attempt: 1 }], ["status", waiting]], { cdk: "CS-FIXTURE" });
const csOrder = await csCancel.client.getNumber();
await assert.rejects(() => csCancel.client.release(csOrder.requestId), /不支持单独释放/);
csCancel.done();

let abortedClient;
const abortedCalls = [];
abortedClient = createGptpluschSmsClient({ cdk, pollIntervalMs: 1, fetchImpl: async (url) => {
  const action = url.pathname.split("/").at(-1);
  abortedCalls.push(action);
  if (action === "status") abortedClient.cancel();
  return new Response(JSON.stringify(action === "redeem" ? redeem : ready));
} });
await assert.rejects(() => abortedClient.getNumber(), /已停止/);
assert.ok(!abortedCalls.includes("start"), "cancellation during status must not allocate a number");

const plainRateLimit = createGptpluschSmsClient({ cdk, fetchImpl: async () => new Response("too many requests", {
  status: 429, headers: { "Retry-After": "7" },
}) });
await assert.rejects(() => plainRateLimit.getNumber(), /请求频繁/);

const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "gptplusch-sms-claims-"));
try {
  const results = await Promise.allSettled([claimGptpluschCdk(temporary, "cs-fixture"), claimGptpluschCdk(temporary, "CS-FIXTURE")]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  await assert.rejects(() => claimGptpluschCdk(temporary, "CS-FIXTURE"), /已提交过/);
  const names = await fs.readdir(temporary);
  assert.equal(names.length, 1);
  assert.match(names[0], /^[a-f0-9]{64}\.json$/);
  assert.ok(!(await fs.readFile(path.join(temporary, names[0]), "utf8")).includes("FIXTURE"));
  assert.equal((await fs.stat(path.join(temporary, names[0]))).mode & 0o777, 0o600);
} finally { await fs.rm(temporary, { recursive: true, force: true }); }
assert.equal(createSmsProvider("gptplusch", { cdk }).pollIntervalMs, 5000);
console.log("PASS: gptplusch CDK redemption, direct/normal cards, number/code binding, uncertain requests, cancellation, rate limits, redaction and persistent duplicate protection");

await import("./sms-recovery.mjs");
await import("./sms-pool.mjs");
await import("./sms-session.mjs");
