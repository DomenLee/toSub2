import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = await fs.mkdtemp(path.join(os.tmpdir(), "tosub2-lane-concurrency-"));
const outputRoot = path.join(root, "output");
const baseUrl = `http://127.0.0.1:${await availablePort()}`;
const mailbox = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end("[]");
});
await new Promise((resolve) => mailbox.listen(0, "127.0.0.1", resolve));
const mailApiUrl = `http://127.0.0.1:${mailbox.address().port}/messages`;

let child;
let childExit;
let headers;
let logs = "";

try {
  await fs.writeFile(path.join(root, "protocol.mjs"), `
import readline from "node:readline";
console.log("Email OTP (r=resend, q=quit):");
const input = readline.createInterface({ input: process.stdin });
input.on("line", () => {});
`);

  await start();

  // 1. Pool-only tasks with idle non-pool: 3 base + 1 borrowed = 4 active, 1 queued
  const poolBatch = await createBatch([1, 2, 3, 4, 5].map((n) => `pool-${n}@example.invalid----pw----${mailApiUrl}`));
  assert.equal(poolBatch.length, 5);
  await waitFor(async () => {
    const snap = await page();
    return snap.stats.active === 4 && snap.stats.queued === 1;
  });
  let snap = await page();
  assert.equal(snap.stats.active, 4, "pool lane must borrow 1 slot when non-pool is idle");
  assert.equal(snap.stats.queued, 1);
  const queuedPool = snap.jobs.find((job) => job.status === "queued");
  assert.equal(queuedPool.queuePosition, 1);

  // 2. Non-pool tasks arrive while pool holds 1 borrowed slot: non-pool starts 2 immediately (total 6 active)
  const nonPoolBatch = await createBatch(
    [1, 2, 3].map((n) => `local-${n}@example.invalid----pw----${mailApiUrl}`),
    { skipPool: true },
  );
  const sessionOnlyBatch = await createBatch(
    [`session-1@example.invalid----pw----${mailApiUrl}`],
    { sessionOnly: true },
  );
  const allNonPool = [...nonPoolBatch, ...sessionOnlyBatch];
  assert.equal(allNonPool.length, 4);

  await waitFor(async () => {
    const current = await page();
    return current.stats.active === 6 && current.stats.queued === 3;
  });
  snap = await page();
  const activePoolJobs = snap.jobs.filter((job) => !job.skipPool && !job.sessionOnly && job.status !== "queued");
  const activeNonPoolJobs = snap.jobs.filter((job) => (job.skipPool || job.sessionOnly) && job.status !== "queued");
  const queuedNonPoolJobs = snap.jobs.filter((job) => (job.skipPool || job.sessionOnly) && job.status === "queued");
  assert.equal(activePoolJobs.length, 4);
  assert.equal(activeNonPoolJobs.length, 2, "non-pool must get 2 slots while pool still holds 1 borrowed slot");
  assert.equal(queuedNonPoolJobs.length, 2);
  assert.deepEqual(queuedNonPoolJobs.map((job) => job.queuePosition).sort((a, b) => a - b), [1, 2], "non-pool queue positions must be independent of pool queue");

  // 3. Cancel 1 active pool job -> pool drops 4 -> 3 (cannot borrow), returned slot goes to non-pool (3 + 3 = 6)
  await cancel(activePoolJobs[0].id);
  await waitFor(async () => {
    const current = await page();
    const curPoolActive = current.jobs.filter((job) => !job.skipPool && !job.sessionOnly && job.status !== "queued" && job.status !== "canceled");
    const curNonPoolActive = current.jobs.filter((job) => (job.skipPool || job.sessionOnly) && job.status !== "queued" && job.status !== "canceled");
    return curPoolActive.length === 3 && curNonPoolActive.length === 3;
  });

  // 4. Cancel all remaining pool jobs -> non-pool immediately borrows 1 slot and reaches 4 active
  snap = await page();
  for (const job of snap.jobs.filter((item) => !item.skipPool && !item.sessionOnly && item.status !== "canceled")) {
    await cancel(job.id);
  }
  await waitFor(async () => {
    const current = await page();
    const curNonPoolActive = current.jobs.filter((job) => (job.skipPool || job.sessionOnly) && job.status !== "queued" && job.status !== "canceled");
    return current.stats.active === 4 && current.stats.queued === 0 && curNonPoolActive.length === 4;
  });

  // 5. While non-pool has 4 active, adding a 5th non-pool job stays queued (max 1 borrowed slot)
  const fifthNonPool = await createBatch([`local-5@example.invalid----pw----${mailApiUrl}`], { skipPool: true });
  assert.equal(fifthNonPool[0].status, "queued");
  snap = await page();
  assert.equal(snap.stats.active, 4, "non-pool must not borrow more than 1 slot from idle pool");
  assert.equal(snap.stats.queued, 1);

  console.log("PASS: console server separates pool/non-pool concurrency (3 each + 1 idle borrow) end-to-end");
} catch (error) {
  error.message += `\nConsole output:\n${logs}`;
  throw error;
} finally {
  await stop();
  mailbox.closeAllConnections?.();
  await new Promise((resolve) => mailbox.close(resolve));
  await fs.rm(root, { recursive: true, force: true });
}

async function start() {
  child = spawn(process.execPath, [path.join(projectRoot, "src/console-server.mjs"), "--port", new URL(baseUrl).port], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ONBOARDING_OUTPUT_ROOT: outputRoot,
      TOSUB2_MAC_CREDENTIAL_ROOT: path.join(root, "credentials"),
      ONBOARDING_PROTOCOL_SCRIPT: path.join(root, "protocol.mjs"),
      TOSUB2_TLS_PROFILE: "chrome142",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  childExit = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { logs = `${logs}${chunk}`.slice(-10_000); });
  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error(`console exited: ${child.exitCode}`);
    try {
      const response = await fetch(`${baseUrl}/api/bootstrap`);
      if (!response.ok) return false;
      headers = { "content-type": "application/json", "x-console-token": (await response.json()).token };
      return true;
    } catch { return false; }
  });
}

async function stop() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const exit = await Promise.race([childExit, delay(5_000).then(() => null)]);
  if (!exit) {
    child.kill("SIGKILL");
    await childExit;
    throw new Error("console did not stop gracefully");
  }
  assert.equal(exit.code, 0, logs);
}

async function createBatch(lines, extra = {}) {
  const response = await fetch(`${baseUrl}/api/jobs/batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: lines.join("\n"), ...extra }),
  });
  assert.equal(response.status, 201, await response.clone().text());
  return (await response.json()).jobs;
}

async function cancel(id) {
  const response = await fetch(`${baseUrl}/api/jobs/${id}/cancel`, {
    method: "POST",
    headers,
    body: "{}",
  });
  assert.equal(response.status, 200, await response.clone().text());
}

async function page() {
  const response = await fetch(`${baseUrl}/api/jobs?page=1`, { headers });
  assert.equal(response.status, 200);
  return response.json();
}

async function waitFor(predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(100);
  }
  throw new Error("Timed out waiting for expected console state");
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function availablePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}
