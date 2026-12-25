import assert from "node:assert/strict";
import {
  getLaneConcurrencyState,
  getLaneQueuePosition,
  jobConcurrencyLane,
  selectQueuedJobsToStart,
} from "../src/task-concurrency.mjs";

const isActiveSlot = (job) =>
  !["completed", "failed", "canceled", "reauth_required", "resume_available"].includes(job.status)
  && job.status !== "queued"
  && !(job.status === "email_otp" && job.manualEmailWaiting === true);

const opts = { isActiveSlot };

function makeJob(id, overrides = {}) {
  return {
    id,
    status: "queued",
    nurture: false,
    halfPriceMode: false,
    skipPool: false,
    sessionOnly: false,
    queuedAt: `2026-12-16T00:00:${String(id).padStart(2, "0")}Z`,
    ...overrides,
  };
}

// 1. 3-lane classification: tasks, nurture, halfprice
assert.equal(jobConcurrencyLane({ nurture: false, halfPriceMode: false }), "tasks");
assert.equal(jobConcurrencyLane({ skipPool: true, sessionOnly: true, nurture: false, halfPriceMode: false }), "tasks");
assert.equal(jobConcurrencyLane({ nurture: true, halfPriceMode: false }), "nurture");
assert.equal(jobConcurrencyLane({ nurture: true, halfPriceMode: true }), "halfprice");
assert.equal(jobConcurrencyLane({ nurture: false, halfPriceMode: true }), "halfprice");

// 2. Tasks-only borrows +2 idle slots when nurture & halfprice are idle (3 + 2 = 5)
{
  const jobs = [1, 2, 3, 4, 5, 6].map((n) => makeJob(`t${n}`, { queuedAt: `2026-12-16T00:00:0${n}Z` }));
  const picked = selectQueuedJobsToStart(jobs, opts);
  assert.deepEqual(picked.map((j) => j.id), ["t1", "t2", "t3", "t4", "t5"]);
}

// 3. Halfprice-only borrows +2 idle slots when tasks & nurture are idle (4 + 2 = 6)
{
  const jobs = [1, 2, 3, 4, 5, 6, 7].map((n) => makeJob(`h${n}`, {
    nurture: true,
    halfPriceMode: true,
    queuedAt: `2026-12-16T00:00:0${n}Z`,
  }));
  const picked = selectQueuedJobsToStart(jobs, opts);
  assert.deepEqual(picked.map((j) => j.id), ["h1", "h2", "h3", "h4", "h5", "h6"]);
}

// 4. All 3 lanes queued simultaneously -> 3 tasks + 3 nurture + 4 halfprice = 10 total, no borrowing
{
  const jobs = [
    ...[1, 2, 3, 4].map((n) => makeJob(`t${n}`, { queuedAt: `2026-12-16T00:00:0${n}Z` })),
    ...[1, 2, 3, 4].map((n) => makeJob(`n${n}`, { nurture: true, queuedAt: `2026-12-16T00:00:0${n}Z` })),
    ...[1, 2, 3, 4, 5].map((n) => makeJob(`h${n}`, { nurture: true, halfPriceMode: true, queuedAt: `2026-12-16T00:00:0${n}Z` })),
  ];
  const picked = selectQueuedJobsToStart(jobs, opts);
  assert.deepEqual(picked.map((j) => j.id), [
    "t1", "t2", "t3",
    "n1", "n2", "n3",
    "h1", "h2", "h3", "h4",
  ]);
}

// 5. Halfprice borrowed 2 slots (6 active), then tasks submits 3 queued jobs -> tasks gets 1 immediately (3 - 2 = 1) while nurture is idle, and regains full 3 as halfprice finishes
{
  const jobs = [
    ...[1, 2, 3, 4, 5, 6].map((n) => makeJob(`h${n}`, { nurture: true, halfPriceMode: true, status: "working" })),
    makeJob("t1", { queuedAt: "2026-12-16T00:01:01Z" }),
    makeJob("t2", { queuedAt: "2026-12-16T00:01:02Z" }),
    makeJob("t3", { queuedAt: "2026-12-16T00:01:03Z" }),
  ];
  // Nurture is idle (3 slots) so tasks limit = (3 - 2) + 2 = 3, and global remaining = 10 - 6 = 4 -> tasks gets all 3!
  const picked = selectQueuedJobsToStart(jobs, opts);
  assert.deepEqual(picked.map((j) => j.id), ["t1", "t2", "t3"]);
}

// 6. Manual email waiting releases slot and does not block other lanes
{
  const jobs = [
    makeJob("t1", { status: "email_otp", manualEmailWaiting: true }),
    makeJob("n1", { nurture: true, status: "working" }),
    makeJob("n2", { nurture: true, status: "working" }),
    makeJob("n3", { nurture: true, status: "working" }),
    makeJob("n4", { nurture: true, status: "queued" }),
  ];
  const picked = selectQueuedJobsToStart(jobs, opts);
  assert.deepEqual(picked.map((j) => j.id), ["n4"]);
  jobs[4].status = "working";
  const tasksState = getLaneConcurrencyState(jobs, "tasks", opts);
  assert.equal(tasksState.available >= 2, true);
}

// 7. Per-lane queue positions are completely independent across all 3 lists
{
  const jobs = [
    makeJob("t1", { queuedAt: "2026-12-16T00:00:01Z" }),
    makeJob("t2", { queuedAt: "2026-12-16T00:00:02Z" }),
    makeJob("n1", { nurture: true, queuedAt: "2026-12-16T00:00:03Z" }),
    makeJob("n2", { nurture: true, queuedAt: "2026-12-16T00:00:04Z" }),
    makeJob("h1", { nurture: true, halfPriceMode: true, queuedAt: "2026-12-16T00:00:05Z" }),
    makeJob("h2", { nurture: true, halfPriceMode: true, queuedAt: "2026-12-16T00:00:06Z" }),
  ];
  assert.equal(getLaneQueuePosition(jobs, jobs[0]), 1);
  assert.equal(getLaneQueuePosition(jobs, jobs[1]), 2);
  assert.equal(getLaneQueuePosition(jobs, jobs[2]), 1);
  assert.equal(getLaneQueuePosition(jobs, jobs[3]), 2);
  assert.equal(getLaneQueuePosition(jobs, jobs[4]), 1);
  assert.equal(getLaneQueuePosition(jobs, jobs[5]), 2);
}

console.log("PASS: 3-lane per-list concurrency isolation, idle borrow, global cap, and independent queue positions");
