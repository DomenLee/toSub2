import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createSync } from "./sync.mjs";
import { createRepair } from "./repair.mjs";
import { createAccounts } from "./accounts.mjs";
import { accountState } from "../../web/src/account-state.js";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "tosub2-local-only-"));
try {
  const job = { id: "local-only", email: "local@example.invalid", skipPool: true, resultSaved: true, status: "completed", outputPath: path.join(root, "oauth.json") };
  const jobs = new Map([[job.id, job]]);
  await fs.writeFile(job.outputPath, JSON.stringify({ type: "sub2api-data", accounts: [{ name: job.email, platform: "openai", type: "oauth", credentials: { email: job.email, access_token: "FAKE_ACCESS", refresh_token: "FAKE_REFRESH", chatgpt_account_id: "workspace" } }] }));
  const stateFile = path.join(root, "sync.json");
  const calls = [];
  const request = async endpoint => { calls.push(endpoint); throw new Error("Local-only task must not query or mutate remote accounts"); };
  const sync = await createSync({ jobs, request, stateFile });
  await sync.sync(job, true);
  assert.deepEqual(calls, []);
  assert.deepEqual(await sync.renameEmail(job, "old@example.invalid"), { updated: false, unbound: true });
  const restored = await createSync({ jobs, request, stateFile });
  await restored.sync(job);
  assert.deepEqual(calls, []);
  const service = createAccounts({ jobs, sync, request });
  const [detail] = await service.details([job]);
  assert.equal(detail.status, "local");
  assert.equal(detail.accountID, null);
  assert.deepEqual(accountState(job, detail), { label: "未入池 · 仅授权", kind: "pending", attention: false });
  assert.deepEqual(calls, []);
  let starts = 0;
  const repair = await createRepair({ jobs, sync: { status: () => [{ id: job.id, accountID: 42, status: "synced" }] }, enabled: true, stateFile: path.join(root, "repair.json"), request: async () => ({ items: [{ id: 42, platform: "openai", type: "oauth", status: "error", error_message: "HTTP 401" }], pages: 1 }), renew: async () => { starts++; } });
  await repair.check();
  assert.equal(starts, 0);
  assert.deepEqual(repair.status().items, []);
  job.skipPool = false;
  await fs.writeFile(job.outputPath, JSON.stringify({ type: "sub2api-data", accounts: [{ name: job.email, platform: "openai", type: "oauth", credentials: { email: job.email, access_token: "FAKE_ACCESS", refresh_token: "FAKE_REFRESH", chatgpt_account_id: "workspace" } }] }));
  await sync.sync(job, true);
  assert.equal(calls.length, 1, "default task must still enter normal synchronization");

  // Promoted local-only task with custom poolGroupIds & forcePriority creates remote account on sync(job, true)
  const promoted = { id: "promoted-local", email: "promoted@example.invalid", skipPool: true, resultSaved: true, status: "completed", outputPath: path.join(root, "promoted.json") };
  const jwt = (payload) => `h.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.s`;
  const token = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "ws-promoted" } });
  await fs.writeFile(promoted.outputPath, JSON.stringify({ type: "sub2api-data", accounts: [{ name: promoted.email, platform: "openai", type: "oauth", credentials: { email: promoted.email, access_token: token, refresh_token: "FAKE_REFRESH", chatgpt_account_id: "ws-promoted" }, extra: {} }] }));
  const createdPayloads = [];
  const promoteSync = await createSync({
    jobs: new Map([[promoted.id, promoted]]),
    stateFile: path.join(root, "promote-sync.json"),
    request: async (endpoint, options = {}) => {
      if (endpoint.startsWith("/api/v1/admin/groups")) return [{ id: 1, name: "标准", platform: "openai", status: "active", rate_multiplier: 1.8 }, { id: 2, name: "低倍率", platform: "openai", status: "active", rate_multiplier: 1 }];
      if (endpoint.startsWith("/api/v1/admin/accounts?")) return { items: [], pages: 1 };
      if (endpoint === "/api/v1/admin/accounts" && options.method === "POST") { createdPayloads.push(options.body); return { id: 99 }; }
      throw new Error("Unexpected endpoint: " + endpoint);
    },
  });
  await promoteSync.sync(promoted, true);
  assert.equal(createdPayloads.length, 0, "skipPool task must not create remote account before promotion");
  promoted.skipPool = false;
  promoted.poolGroupIds = [2];
  promoted.forcePriority = true;
  await promoteSync.sync(promoted, true);
  assert.equal(createdPayloads.length, 1, "promoted task must create remote account on forced sync");
  assert.deepEqual(createdPayloads[0].group_ids, [2]);
  assert.equal(createdPayloads[0].force_priority, true);
  assert.equal(promoteSync.status().find(item => item.id === promoted.id)?.accountID, 99);
  console.log("PASS: authorization-only skips sync, forced retry, rename and repair; local detail is not an error; default sync and promotion sync work");
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
