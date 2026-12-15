/** Parallel projects receive disjoint leases, not a copy of the entire host. */
export function projectResourceBudget(plan, lanes) {
  if (
    !Number.isSafeInteger(lanes) ||
    lanes < 1 ||
    lanes > plan.workers ||
    lanes > plan.io ||
    lanes > plan.compression
  )
    throw Error("project lanes must fit the compiler CPU and I/O lease");
  const memoryBytes = Math.floor(plan.memoryBytes / lanes);
  if (memoryBytes < 1) throw Error("project lanes exceed the compiler memory lease");
  const workers = Math.max(1, Math.floor(plan.workers / lanes));
  return {
    ...plan,
    workers,
    memoryBytes,
    io: Math.max(1, Math.floor(plan.io / lanes)),
    compression: Math.max(1, Math.floor(plan.compression / lanes)),
    ...(plan.retainedWorkerBytes !== undefined
      ? { retainedWorkerBytes: Math.min(plan.retainedWorkerBytes, Math.floor(memoryBytes / workers)) }
      : {}),
    ...(plan.retainedLargeWorkerBytes
      ? { retainedLargeWorkerBytes: Math.min(plan.retainedLargeWorkerBytes, memoryBytes) }
      : {}),
  };
}

/** Share the same minimum per-project memory as the standalone indexer. A
 * single expected repair can spend the entire lease. Unexpected misses queue. */
export function collectionLanes(plan) {
  const missing = Number(process.env.AIRI_COMMAND_INDEX_MISSES);
  return Math.max(
    1,
    Math.min(
      Number.isSafeInteger(missing) ? missing : 2,
      2,
      plan.workers,
      plan.io,
      plan.compression,
      Math.floor(plan.memoryBytes / (8 * 2 ** 30)),
    ),
  );
}

export const collectionResources = (plan) => projectResourceBudget(plan, collectionLanes(plan));

// Relation assembly creates short-lived records much faster than it grows
// the retained graph. Size the nursery per collector, never via NODE_OPTIONS
// inherited by language tools. Honor an explicit caller override.
export function collectorHeapFlags(plan) {
  if (/--max[-_]semi[-_]space[-_]size/u.test(process.env.NODE_OPTIONS ?? "")) return [];
  const semiMiB = plan.memoryBytes >= 12 * 2 ** 30 ? 64 : plan.memoryBytes >= 8 * 2 ** 30 ? 32 : 0;
  return semiMiB ? [`--max-semi-space-size=${semiMiB}`] : [];
}
