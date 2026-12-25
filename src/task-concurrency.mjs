export const DEFAULT_TASKS_MAX_ACTIVE_JOBS = 3;
export const DEFAULT_NURTURE_MAX_ACTIVE_JOBS = 3;
export const DEFAULT_HALFPRICE_MAX_ACTIVE_JOBS = 4;
export const DEFAULT_IDLE_BORROW_SLOTS = 2;

// Backward-compatible aliases
export const DEFAULT_POOL_MAX_ACTIVE_JOBS = DEFAULT_TASKS_MAX_ACTIVE_JOBS;
export const DEFAULT_NON_POOL_MAX_ACTIVE_JOBS = DEFAULT_NURTURE_MAX_ACTIVE_JOBS;

export const CONCURRENCY_LANES = ["tasks", "nurture", "halfprice"];

export function jobConcurrencyLane(job) {
  if (job?.halfPriceMode === true) return "halfprice";
  if (job?.nurture === true) return "nurture";
  return "tasks";
}

function laneLimits(options = {}) {
  const tasksLimit = Number.isSafeInteger(options.tasksLimit) && options.tasksLimit >= 1
    ? options.tasksLimit
    : (Number.isSafeInteger(options.poolLimit) && options.poolLimit >= 1
      ? options.poolLimit
      : DEFAULT_TASKS_MAX_ACTIVE_JOBS);
  const nurtureLimit = Number.isSafeInteger(options.nurtureLimit) && options.nurtureLimit >= 1
    ? options.nurtureLimit
    : (Number.isSafeInteger(options.nonPoolLimit) && options.nonPoolLimit >= 1
      ? options.nonPoolLimit
      : DEFAULT_NURTURE_MAX_ACTIVE_JOBS);
  const halfpriceLimit = Number.isSafeInteger(options.halfpriceLimit) && options.halfpriceLimit >= 1
    ? options.halfpriceLimit
    : DEFAULT_HALFPRICE_MAX_ACTIVE_JOBS;
  return {
    tasks: tasksLimit,
    nurture: nurtureLimit,
    halfprice: halfpriceLimit,
  };
}

function normalizedIdleBorrow(options = {}) {
  return Number.isSafeInteger(options.idleBorrow) && options.idleBorrow >= 0
    ? options.idleBorrow
    : DEFAULT_IDLE_BORROW_SLOTS;
}

export function getLaneConcurrencyState(jobs, lane, options = {}) {
  const targetLane = CONCURRENCY_LANES.includes(lane) ? lane : "tasks";
  const limits = laneLimits(options);
  const baseLimit = limits[targetLane];
  const totalCap = limits.tasks + limits.nurture + limits.halfprice;
  const idleBorrow = normalizedIdleBorrow(options);
  const isActiveSlot = options.isActiveSlot || (() => false);
  const isQueued = options.isQueued || ((item) => item?.status === "queued");

  const activeByLane = { tasks: 0, nurture: 0, halfprice: 0 };
  const queuedByLane = { tasks: 0, nurture: 0, halfprice: 0 };

  for (const item of jobs) {
    const itemLane = jobConcurrencyLane(item);
    if (Boolean(isActiveSlot(item))) activeByLane[itemLane] += 1;
    if (Boolean(isQueued(item))) queuedByLane[itemLane] += 1;
  }

  const active = activeByLane[targetLane];
  const queued = queuedByLane[targetLane];
  const otherLanes = CONCURRENCY_LANES.filter((name) => name !== targetLane);
  const otherActive = otherLanes.reduce((sum, name) => sum + activeByLane[name], 0);
  const otherQueued = otherLanes.reduce((sum, name) => sum + queuedByLane[name], 0);
  const totalActive = active + otherActive;

  // How many slots other lanes are currently borrowing above their own base limits
  const borrowedByOther = otherLanes.reduce(
    (sum, name) => sum + Math.max(0, activeByLane[name] - limits[name]),
    0,
  );
  // Idle capacity available from lanes that have zero active and zero queued jobs
  const idlePoolCapacity = otherLanes.reduce(
    (sum, name) => (activeByLane[name] === 0 && queuedByLane[name] === 0 ? sum + limits[name] : sum),
    0,
  );
  const canBorrow = idlePoolCapacity > 0;
  const borrowSlots = canBorrow ? Math.min(idleBorrow, idlePoolCapacity) : 0;
  const laneLimit = Math.max(0, baseLimit - borrowedByOther) + borrowSlots;
  const globalRemaining = Math.max(0, totalCap - totalActive);
  const available = Math.min(Math.max(0, laneLimit - active), globalRemaining);

  return {
    lane: targetLane,
    baseLimit,
    active,
    queued,
    otherActive,
    otherQueued,
    borrowedByOther,
    canBorrow,
    borrowSlots,
    limit: laneLimit,
    totalCap,
    available,
  };
}

export function selectQueuedJobsToStart(jobs, options = {}) {
  const allJobs = Array.isArray(jobs) ? jobs : [...jobs];
  const isQueued = options.isQueued || ((item) => item?.status === "queued");
  const isActiveSlot = options.isActiveSlot || (() => false);
  const selected = [];
  const selectedIds = new Set();

  const virtualOptions = {
    ...options,
    isActiveSlot: (item) => selectedIds.has(item?.id) || Boolean(isActiveSlot(item)),
    isQueued: (item) => !selectedIds.has(item?.id) && Boolean(isQueued(item)),
  };

  for (const lane of CONCURRENCY_LANES) {
    const state = getLaneConcurrencyState(allJobs, lane, virtualOptions);
    if (state.available <= 0) continue;
    const queuedJobs = allJobs
      .filter((item) => virtualOptions.isQueued(item) && jobConcurrencyLane(item) === lane)
      .sort((a, b) => String(a.queuedAt || a.createdAt || "").localeCompare(String(b.queuedAt || b.createdAt || "")));
    const picked = queuedJobs.slice(0, state.available);
    for (const item of picked) {
      selected.push(item);
      if (item?.id !== undefined) selectedIds.add(item.id);
    }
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
