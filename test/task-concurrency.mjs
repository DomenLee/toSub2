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
    skipPool: false,
    sessionOnly: false,
    queuedAt: `2026-12-16T00:00:${String(id).padStart(2, "0")}Z`,
    ...overrides,
  };
}

// Lane classification
assert.equal(jobConcurrencyLane({ skipPool: false, sessionOnly: false }), "pool");
assert.equal(jobConcurrencyLane({ skipPool: true, sessionOnly: false }), "non_pool");
assert.equal(jobConcurrencyLane({ skipPool: false, sessionOnly: true }), "non_pool");
assert.equal(jobConcurrencyLane({ skipPool: true, sessionOnly: true }), "non_pool");

// Pool-only tasks borrow 1 slot when non-pool has no tasks (3 + 1 = 4)
{
  const jobs = [1, 2, 3, 4, 5].map((n) => makeJob(`p${n}`, { queuedAt: `2026-12-16T00:00:0${n}Z` }));
  const picked = selectQueuedJobsToStart(jobs, opts);
  assert.deepEqual(picked.map((j) => j.id), ["p1", "p2", "p3", "p4"]);
}

// Non-pool-only tasks (both skipPool and sessionOnly) borrow 1 slot when pool has no tasks (3 + 1 = 4)
{
  const jobs = [
    makeJob("n1", { skipPool: true, queuedAt: "2026-12-16T00:00:01Z" }),
    makeJob("n2", { sessionOnly: true, queuedAt: "2026-12-16T00:00:02Z" }),
    makeJob("n3", { skipPool: true, queuedAt: "2026-12-16T00:00:03Z" }),
    makeJob("n4", { sessionOnly: true, queuedAt: "2026-12-16T00:00:04Z" }),
    makeJob("n5", { skipPool: true, queuedAt: "2026-12-16T00:00:05Z" }),
  ];
  const picked = selectQueuedJobsToStart(jobs, opts);
  assert.deepEqual(picked.map((j) => j.id), ["n1", "n2", "n3", "n4"]);
}

// Both lanes queued simultaneously -> 3 each, no borrowing (total 6)
{
  const jobs = [
    ...[1, 2, 3, 4].map((n) => makeJob(`p${n}`, { queuedAt: `2026-12-16T00:00:0${n}Z` })),
    ...[1, 2, 3, 4].map((n) => makeJob(`n${n}`, { skipPool: true, queuedAt: `2026-12-16T00:00:0${n}Z` })),
  ];
  const picked = selectQueuedJobsToStart(jobs, opts);
  assert.deepEqual(picked.map((j) => j.id), ["p1", "p2", "p3", "n1", "n2", "n3"]);
}

// Other side has 1 active task -> cannot borrow even if other side has 2 free slots
{
  const jobs = [
    makeJob("p1", { status: "working" }),
    makeJob("n1", { skipPool: true, status: "working" }),
    makeJob("n2", { skipPool: true, status: "working" }),
    makeJob("n3", { skipPool: true, status: "working" }),
    makeJob("n4", { skipPool: true, status: "queued" }),
  ];
  const nonPoolState = getLaneConcurrencyState(jobs, "non_pool", opts);
  assert.equal(nonPoolState.limit, 3);
  assert.equal(nonPoolState.available, 0);
  assert.deepEqual(selectQueuedJobsToStart(jobs, opts), []);
}

// Pool borrowed 1 slot (4 active), then non-pool submits 3 queued tasks -> non-pool immediately gets 2 (total 6)
{
  const jobs = [
    makeJob("p1", { status: "working" }),
    makeJob("p2", { status: "working" }),
    makeJob("p3", { status: "working" }),
    makeJob("p4", { status: "working" }),
    makeJob("p5", { status: "queued" }),
    makeJob("n1", { skipPool: true, status: "queued", queuedAt: "2026-12-16T00:01:01Z" }),
    makeJob("n2", { skipPool: true, status: "queued", queuedAt: "2026-12-16T00:01:02Z" }),
    makeJob("n3", { skipPool: true, status: "queued", queuedAt: "2026-12-16T00:01:03Z" }),
  ];
  const picked = selectQueuedJobsToStart(jobs, opts);
  assert.deepEqual(picked.map((j) => j.id), ["n1", "n2"]);
  // Once one pool job finishes (pool active drops 4 -> 3), pool stays at 3 and non-pool gets its 3rd slot
  jobs[0].status = "completed";
  jobs[5].status = "working";
  jobs[6].status = "working";
  const nextPicked = selectQueuedJobsToStart(jobs, opts);
  assert.deepEqual(nextPicked.map((j) => j.id), ["n3"]);
}

// Manual email waiting releases slot and does not block other lane from borrowing
{
  const jobs = [
    makeJob("p1", { status: "email_otp", manualEmailWaiting: true }),
    makeJob("n1", { skipPool: true, status: "working" }),
    makeJob("n2", { skipPool: true, status: "working" }),
    makeJob("n3", { skipPool: true, status: "working" }),
    makeJob("n4", { skipPool: true, status: "queued" }),
  ];
  const picked = selectQueuedJobsToStart(jobs, opts);
  assert.deepEqual(picked.map((j) => j.id), ["n4"]);
  // Even after non-pool borrows 1 (4 active), manual-waiting pool job can still resume (limit = 3 - 1 = 2)
  jobs[4].status = "working";
  const poolState = getLaneConcurrencyState(jobs, "pool", opts);
  assert.equal(poolState.limit, 2);
  assert.equal(poolState.available, 2);
}

// Per-lane queue position is independent between pool and non-pool
{
  const jobs = [
    makeJob("p1", { status: "queued", queuedAt: "2026-12-16T00:00:01Z" }),
    makeJob("p2", { status: "queued", queuedAt: "2026-12-16T00:00:02Z" }),
    makeJob("n1", { skipPool: true, status: "queued", queuedAt: "2026-12-16T00:00:03Z" }),
    makeJob("n2", { sessionOnly: true, status: "queued", queuedAt: "2026-12-16T00:00:04Z" }),
  ];
  assert.equal(getLaneQueuePosition(jobs, jobs[0]), 1);
  assert.equal(getLaneQueuePosition(jobs, jobs[1]), 2);
  assert.equal(getLaneQueuePosition(jobs, jobs[2]), 1);
  assert.equal(getLaneQueuePosition(jobs, jobs[3]), 2);
}

console.log("PASS: task concurrency lane isolation, single-slot idle borrow, slot return, and per-lane queue positions");
