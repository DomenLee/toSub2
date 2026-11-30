import assert from "node:assert/strict";
import { createSms688Client, Sms688Error } from "../src/sms688.mjs";

const ready = { job_id: "lease-1", status: "waiting_code", phone_ready: true, phone: "60123456789", can_release: true };
const reply = (lease, status = 200) => new Response(JSON.stringify({ lease }), { status });
const options = { apiKey: "test-sms688-key", pollIntervalMs: 1, phoneTimeoutMs: 100 };
const calls = [];
let queries = 0;
const client = createSms688Client({ ...options, fetchImpl: async (url, init) => {
  calls.push({ path: url.pathname, ...init });
  if (init.method === "POST") return reply({ job_id: "lease-1", status: "queued", phone: "60123456789", phone_ready: false }, 202);
  queries++;
  return reply(queries < 2 ? { ...ready, phone_ready: false } : queries < 4 ? ready : { ...ready, status: "code_received", sms_code: "012345" });
} });
assert.deepEqual(await client.getNumber(), { number: "+60123456789", requestId: "lease-1" });
assert.equal(queries, 2, "must wait for phone_ready even when phone already exists");
assert.deepEqual(await client.getSms("lease-1"), { status: "waiting" });
assert.deepEqual(await client.getSms("lease-1"), { status: "received", code: "012345" });
assert.equal(calls.filter(call => call.method === "POST").length, 1);
assert.ok(calls.every(call => call.headers.authorization === "Bearer test-sms688-key"));
assert.ok(calls.every(call => call.redirect === "error"));
assert.ok(calls[0].headers["Idempotency-Key"]);

const keys = [];
const retry = createSms688Client({ ...options, fetchImpl: async (_url, init) => {
  keys.push(init.headers["Idempotency-Key"]);
  if (keys.length === 1) throw new Error("network test-sms688-key");
  return reply(ready, 202);
} });
await retry.getNumber();
assert.equal(keys.length, 2);
assert.equal(keys[0], keys[1], "creation retry must keep its idempotency key");

const limited = createSms688Client({ ...options, fetchImpl: async () => new Response("test-sms688-key", { status: 429, headers: { "Retry-After": "3" } }) });
await assert.rejects(() => limited.getSms("lease-1"), error => error instanceof Sms688Error && !error.terminal && error.retryAfterMs === 3000);
for (const status of [401, 403, 404, 409, 423]) {
  const failed = createSms688Client({ ...options, fetchImpl: async () => new Response("test-sms688-key", { status }) });
  await assert.rejects(() => failed.getNumber(), error => error.terminal && !error.message.includes("test-sms688-key") && error.message.includes(String(status)));
}
for (const lease of [
  { ...ready, job_id: "other" },
  { ...ready, needs_phone_change: true },
  { ...ready, status: "error" },
  { ...ready, status: "code_received", sms_code: "1234567" },
  { ...ready, sms_code: "123456" },
]) {
  const failed = createSms688Client({ ...options, fetchImpl: async () => reply(lease) });
  await assert.rejects(() => failed.getSms("lease-1"), Sms688Error);
}
let releasing = false;
let releaseChecks = 0;
let releaseHeaders;
const releasable = createSms688Client({ ...options, fetchImpl: async (url, init) => {
  if (url.pathname.endsWith("/release")) {
    releasing = true;
    releaseHeaders = init.headers;
    return reply({ ...ready, pending: true }, 202);
  }
  if (releasing && ++releaseChecks === 2) return reply({ ...ready, status: "cancelled" });
  return reply({ ...ready, execution_generation: 2, lease_generation: 3 });
} });
assert.equal(await releasable.release("lease-1"), true);
assert.equal(releaseChecks, 2, "release 202 must be followed by confirmation");
assert.equal(releaseHeaders["X-Execution-Generation"], "2");
assert.equal(releaseHeaders["X-Phone-Lease-Generation"], "3");
assert.ok(releaseHeaders["Idempotency-Key"]);

let canceled = false;
let created;
const allocated = new Promise(resolve => { created = resolve; });
const cancelable = createSms688Client({ ...options, fetchImpl: async (url, init) => {
  if (url.pathname.endsWith("/release")) canceled = true;
  if (init.method === "POST") created();
  return reply({ ...ready, phone_ready: false, status: canceled ? "cancelled" : "queued" });
} });
const pending = cancelable.getNumber();
await allocated;
cancelable.cancel();
await assert.rejects(() => pending, /已取消/);
assert.equal(canceled, true, "cancel during allocation must release the lease");
console.log("PASS: SMS688 readiness, same-lease polling, idempotency, rate limits, redaction, validation, release confirmation and cancellation");
