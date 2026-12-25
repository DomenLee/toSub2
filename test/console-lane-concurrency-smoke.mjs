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

  // 1. Tasks-only with idle nurture & halfprice: 3 base + 2 borrowed = 5 active, 1 queued
  const tasksBatch = await createBatch([1, 2, 3, 4, 5, 6].map((n) => `task-${n}@example.invalid----pw----${mailApiUrl}`));
  assert.equal(tasksBatch.length, 6);
  await waitFor(async () => {
    const snap = await page("all");
    return snap.stats.active === 5 && snap.stats.queued === 1;
  });
  let snap = await page("all");
  assert.equal(snap.stats.active, 5, "tasks lane must borrow 2 slots when nurture and halfprice are idle");
  assert.equal(snap.stats.queued, 1);
  const queuedTask = snap.jobs.find((job) => job.status === "queued");
  assert.equal(queuedTask.queuePosition, 1);

  // 2. Nurture tasks arrive while tasks holds 2 borrowed slots and halfprice is idle:
  //    nurture gets 3 immediately (base 3 - 2 borrowed + 2 idle from halfprice = 3), 1 queued
  const nurtureBatch = await createBatch(
    [1, 2, 3, 4].map((n) => `nurture-${n}@example.invalid----pw----${mailApiUrl}`),
    { nurture: true, skipPool: true, sessionOnly: true },
  );
  assert.equal(nurtureBatch.length, 4);
  await waitFor(async () => {
    const nSnap = await page("nurture");
    return nSnap.jobs.filter((j) => j.status !== "queued" && j.status !== "canceled").length === 3
      && nSnap.jobs.filter((j) => j.status === "queued").length === 1;
  });
  const nurtureQueued = (await page("nurture")).jobs.filter((j) => j.status === "queued");
  assert.equal(nurtureQueued.length, 1);
  assert.equal(nurtureQueued[0].queuePosition, 1, "nurture queue position must be independent of tasks queue");

  // 3. Halfprice tasks arrive while tasks=5 and nurture=3 (total 8 active, global cap 10):
  //    halfprice immediately starts 2 (global remaining 10 - 8 = 2), 3 queued
  const hpBatch = await createBatch(
    [1, 2, 3, 4, 5].map((n) => `hp-${n}@example.invalid----pw----${mailApiUrl}`),
    { nurture: true, halfPriceMode: true, halfPriceCheckOnly: true, skipPool: true, sessionOnly: true },
  );
  assert.equal(hpBatch.length, 5);
  await waitFor(async () => {
    const hSnap = await page("halfprice");
    return hSnap.jobs.filter((j) => j.status !== "queued" && j.status !== "canceled").length === 2
      && hSnap.jobs.filter((j) => j.status === "queued").length === 3;
  });

  // 4. Cancel 2 active tasks jobs -> tasks drops 5 -> 3 (returned 2 borrowed slots go to halfprice -> 4 active)
  const activeTaskJobs = (await page("all")).jobs.filter((j) => j.status !== "queued" && j.status !== "canceled");
  await cancel(activeTaskJobs[0].id);
  await cancel(activeTaskJobs[1].id);
  await waitFor(async () => {
    const tActive = (await page("all")).jobs.filter((j) => j.status !== "queued" && j.status !== "canceled").length;
    const hActive = (await page("halfprice")).jobs.filter((j) => j.status !== "queued" && j.status !== "canceled").length;
    return tActive === 3 && hActive === 4;
  });

  // 5. Cancel all tasks & nurture jobs -> halfprice borrows +2 idle slots and reaches 5 active (all 5 running)
  for (const job of (await page("all")).jobs.filter((j) => j.status !== "canceled")) await cancel(job.id);
  for (const job of (await page("nurture")).jobs.filter((j) => j.status !== "canceled")) await cancel(job.id);
  await waitFor(async () => {
    const hSnap = await page("halfprice");
    return hSnap.jobs.filter((j) => j.status !== "queued" && j.status !== "canceled").length === 5
      && hSnap.jobs.filter((j) => j.status === "queued").length === 0;
  });

  // 6. Add 2 more halfprice jobs -> 6th starts (4 + 2 borrow = 6), 7th stays queued
  await createBatch(
    [6, 7].map((n) => `hp-${n}@example.invalid----pw----${mailApiUrl}`),
    { nurture: true, halfPriceMode: true, halfPriceCheckOnly: true, skipPool: true, sessionOnly: true },
  );
  await waitFor(async () => {
    const hSnap = await page("halfprice");
    return hSnap.jobs.filter((j) => j.status !== "queued" && j.status !== "canceled").length === 6
      && hSnap.jobs.filter((j) => j.status === "queued").length === 1;
  });

  console.log("PASS: console server separates tasks/nurture/halfprice concurrency (3/3/4 + 2 idle borrow) end-to-end");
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

async function page(category = "all") {
  const query = category && category !== "all" ? `&category=${encodeURIComponent(category)}` : "";
  const response = await fetch(`${baseUrl}/api/jobs?page=1${query}`, { headers });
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
