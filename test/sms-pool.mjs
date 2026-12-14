import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createSmsPool } from "../src/sms-pool.mjs";
import { claimGptpluschCdk } from "../src/gptplusch-sms.mjs";
const root = await fs.mkdtemp(path.join(os.tmpdir(), "sms-pool-test-"));
try {
  const options = { filePath: path.join(root, "pool.enc"), keyFile: path.join(root, "key"), claimsDirectory: path.join(root, "claims") };
  await fs.writeFile(options.keyFile, crypto.randomBytes(32).toString("hex"), { mode: 0o600 });
  const pool = createSmsPool(options);
  assert.equal(await pool.claim("empty", "empty@example.invalid"), null);
  await claimGptpluschCdk(options.claimsDirectory, "CS-OLD");
  const imported = await pool.importText("cs-one\nCS-TWO\ncs-one\ninvalid card\nCS-OLD");
  assert.equal(imported.added, 3);
  assert.equal(imported.duplicate, 1);
  assert.deepEqual(imported.errors.map(e => e.line), [4]);
  assert.equal(imported.available, 2);
  const claims = await Promise.all([1, 2, 3].map(i => pool.claim(`job${i}`, `${i}@example.invalid`)));
  assert.equal(claims.filter(Boolean).length, 2);
  assert.notEqual(claims[0].id, claims[1].id);
  await pool.settle(claims[0].id, "wrong-job", "used");
  assert.equal((await pool.summary()).items.find(i => i.id === claims[0].id).status, "assigned");
  await pool.settle(claims[0].id, "job1", "used");
  await createSmsPool(options).recover();
  const state = await pool.summary();
  assert.deepEqual(state.items.map(i => i.status), ["used", "review", "review"]);
  await pool.importText("cs-one\nCS-TWO");
  assert.equal((await pool.summary()).available, 0);
  for (const text of [JSON.stringify(state), await fs.readFile(options.filePath, "utf8")]) {
    for (const card of ["CS-ONE", "CS-TWO", "CS-OLD"]) assert.ok(!text.includes(card));
  }
  assert.equal((await fs.stat(options.filePath)).mode & 0o777, 0o600);
  const saved = await fs.readFile(options.filePath);
  await fs.writeFile(options.keyFile, crypto.randomBytes(32).toString("hex"));
  await assert.rejects(() => pool.importText("CS-NEW"), /核对加密密钥/);
  assert.deepEqual(await fs.readFile(options.filePath), saved);
  console.log("PASS: encrypted CDK pool, redaction, deduplication, exclusive concurrent claims, owner checks and restart quarantine");
} finally { await fs.rm(root, { recursive: true, force: true }); }
