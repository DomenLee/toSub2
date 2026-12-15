export const DEFAULT_POOL_MAX_ACTIVE_JOBS = 3;
export const DEFAULT_NON_POOL_MAX_ACTIVE_JOBS = 3;
export const DEFAULT_IDLE_BORROW_SLOTS = 1;

export function jobConcurrencyLane(job) {
  return job?.skipPool || job?.sessionOnly ? "non_pool" : "pool";
}

function laneBaseLimit(lane, options = {}) {
  const poolLimit = Number.isSafeInteger(options.poolLimit) && options.poolLimit >= 1
    ? options.poolLimit
    : DEFAULT_POOL_MAX_ACTIVE_JOBS;
  const nonPoolLimit = Number.isSafeInteger(options.nonPoolLimit) && options.nonPoolLimit >= 1
    ? options.nonPoolLimit
    : DEFAULT_NON_POOL_MAX_ACTIVE_JOBS;
  return lane === "non_pool" ? nonPoolLimit : poolLimit;
}

function normalizedIdleBorrow(options = {}) {
  return Number.isSafeInteger(options.idleBorrow) && options.idleBorrow >= 0
    ? options.idleBorrow
    : DEFAULT_IDLE_BORROW_SLOTS;
}

export function getLaneConcurrencyState(jobs, lane, options = {}) {
  const otherLane = lane === "non_pool" ? "pool" : "non_pool";
  const baseLimit = laneBaseLimit(lane, options);
  const otherBaseLimit = laneBaseLimit(otherLane, options);
  const idleBorrow = normalizedIdleBorrow(options);
  const isActiveSlot = options.isActiveSlot || (() => false);
  const isQueued = options.isQueued || ((item) => item?.status === "queued");

  let active = 0;
  let queued = 0;
  let otherActive = 0;
  let otherQueued = 0;

  for (const item of jobs) {
    const itemLane = jobConcurrencyLane(item);
    const occupying = Boolean(isActiveSlot(item));
    const waitingInQueue = Boolean(isQueued(item));
    if (itemLane === lane) {
      if (occupying) active += 1;
      if (waitingInQueue) queued += 1;
    } else {
      if (occupying) otherActive += 1;
      if (waitingInQueue) otherQueued += 1;
    }
  }

  const borrowedByOther = Math.max(0, otherActive - otherBaseLimit);
  const canBorrow = otherActive === 0 && otherQueued === 0;
  const borrowSlots = canBorrow ? Math.min(idleBorrow, otherBaseLimit) : 0;
  const limit = Math.max(0, baseLimit - borrowedByOther) + borrowSlots;
  const available = Math.max(0, limit - active);

  return {
    lane,
    baseLimit,
    active,
    queued,
    otherActive,
    otherQueued,
    borrowedByOther,
    canBorrow,
    borrowSlots,
    limit,
    available,
  };
}

export function selectQueuedJobsToStart(jobs, options = {}) {
  const allJobs = Array.isArray(jobs) ? jobs : [...jobs];
  const isQueued = options.isQueued || ((item) => item?.status === "queued");
  const selected = [];

  for (const lane of ["pool", "non_pool"]) {
    const state = getLaneConcurrencyState(allJobs, lane, options);
    if (state.available <= 0) continue;
    const queuedJobs = allJobs
      .filter((item) => isQueued(item) && jobConcurrencyLane(item) === lane)
      .sort((a, b) => String(a.queuedAt || a.createdAt || "").localeCompare(String(b.queuedAt || b.createdAt || "")));
    selected.push(...queuedJobs.slice(0, state.available));
  }

  return selected;
}

export function getLaneQueuePosition(jobs, job, options = {}) {
  const isQueued = options.isQueued || ((item) => item?.status === "queued");
  if (!isQueued(job)) return 0;
  const allJobs = Array.isArray(jobs) ? jobs : [...jobs];
  const lane = jobConcurrencyLane(job);
  return allJobs
    .filter((item) => isQueued(item) && jobConcurrencyLane(item) === lane)
    .sort((a, b) => String(a.queuedAt || a.createdAt || "").localeCompare(String(b.queuedAt || b.createdAt || "")))
    .findIndex((item) => item.id === job.id) + 1;
}
