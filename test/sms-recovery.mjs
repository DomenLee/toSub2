import assert from "node:assert/strict";
import { createGptpluschSmsClient } from "../src/gptplusch-sms.mjs";
const initial = { status: "WAITING_SMS", phone: "+60123456789", attempt: 1, canSwitch: true, remainingSwitches: 2, code: "" };
const next = { ...initial, phone: "+60199999999", attempt: 2, remainingSwitches: 1 };
function fixture(steps, options = {}) {
  const calls = [], sleeps = [], waits = [];
  let claims = 0;
  const client = createGptpluschSmsClient({ cdk: "CS-FIXTURE", claim: async () => { claims++; }, sleep: async ms => { sleeps.push(ms); }, onStockWait: at => waits.push(at), ...options,
    fetchImpl: async (url, init) => {
      const action = url.pathname.split("/").at(-1);
      const body = JSON.parse(init.body);
      calls.push({ action, body });
      const step = steps.shift();
      assert.ok(step, `unexpected ${action}`);
      assert.equal(action, step[0]);
      assert.deepEqual(body, action === "redeem" ? { code: options.cdk || "CS-FIXTURE" } : action === "switch" ? { ticket: "fixture-ticket", expectedPhone: initial.phone, expectedAttempt: 1 } : { ticket: "fixture-ticket" });
      if (step[1] instanceof Error) throw step[1];
      return new Response(JSON.stringify(step[1]), { status: step[2] || 200 });
    },
  });
  return { client, calls, sleeps, waits, claims: () => claims, done: () => assert.equal(steps.length, 0) };
}
const redeem = ["redeem", { ticket: "fixture-ticket", business: "OpenAI", mode: "direct" }];
const shortage = ["redeem", { code: "SMS_NO_AVAILABLE_NUMBERS" }, 503];
const stock = fixture([shortage, shortage, redeem, ["status", initial]]);
await stock.client.getNumber();
assert.deepEqual(stock.sleeps, [30000, 30000]);
assert.equal(stock.claims(), 1);
assert.equal(stock.waits.filter(Boolean).length, 2);
stock.done();
const ordinary = fixture([["redeem", { ticket: "fixture-ticket", business: "OpenAI" }], ["status", { status: "READY" }], ["start", shortage[1], 503], ["start", initial]], { cdk: "fixture-normal" });
await ordinary.client.getNumber();
assert.deepEqual(ordinary.sleeps, [30000]);
ordinary.done();
for (const body of [{ code: "SMS_RESULT_UNKNOWN" }, { code: "SMS_NO_AVAILABLE_NUMBERS", ticket: "maybe-allocated" }]) {
  const fail = fixture([["redeem", body, 502]]);
  await assert.rejects(() => fail.client.getNumber());
  assert.equal(fail.sleeps.length, 0);
  fail.done();
}
const canceled = fixture([shortage], { sleep: async () => canceled.client.cancel() });
await assert.rejects(() => canceled.client.getNumber());
canceled.done();
const switched = fixture([redeem, ["status", initial], ["status", { ...initial, status: "FAILED" }], ["status", initial], ["switch", { status: "UNKNOWN" }], ["status", next], ["status", { ...next, status: "CODE_RECEIVED", code: "654321" }]]);
const order = await switched.client.getNumber();
await assert.rejects(() => switched.client.getSms(order.requestId), e => e.canSwitch && e.code === "SMS_TIMEOUT");
assert.equal((await switched.client.switchNumber(order.requestId)).number, next.phone);
assert.equal((await switched.client.getSms(order.requestId)).code, "654321");
assert.equal(switched.calls.filter(c => c.action === "redeem").length, 1);
switched.done();
const uncertain = fixture([redeem, ["status", initial], ["status", initial], ["switch", new Error("lost")], ["status", initial], ["status", next]]);
const uncertainOrder = await uncertain.client.getNumber();
await assert.rejects(() => uncertain.client.switchNumber(uncertainOrder.requestId), e => e.recoverSwitch);
assert.equal((await uncertain.client.switchNumber(uncertainOrder.requestId)).number, next.phone);
assert.equal(uncertain.calls.filter(c => c.action === "switch").length, 1);
uncertain.done();
for (const state of [{ ...initial, canSwitch: false }, { ...initial, remainingSwitches: 0 }, { ...initial, attempt: 2 }, { ...initial, phone: next.phone }]) {
  const reject = fixture([redeem, ["status", initial], ["status", state]]);
  const id = (await reject.client.getNumber()).requestId;
  await assert.rejects(() => reject.client.switchNumber(id));
  reject.done();
}
const late = fixture([redeem, ["status", initial], ["status", { ...initial, status: "CODE_RECEIVED", code: "654321" }]]);
assert.equal((await late.client.switchNumber((await late.client.getNumber()).requestId)).received, true);
late.done();
console.log("PASS: 30s shortage retry, single claim, cancellation, original ticket switch, late code, uncertain switch reconciliation and phone/attempt guards");
const concurrent = fixture([redeem, ["status", initial], ["status", initial], ["switch", {}], ["status", next]]);
const concurrentId = (await concurrent.client.getNumber()).requestId;
const switching = concurrent.client.switchNumber(concurrentId);
await assert.rejects(() => concurrent.client.switchNumber(concurrentId), /正在换号/);
await switching;
concurrent.done();
const stopped = fixture([redeem, ["status", initial]]);
const stoppedId = (await stopped.client.getNumber()).requestId;
stopped.client.cancel();
await assert.rejects(() => stopped.client.switchNumber(stoppedId));
stopped.done();
