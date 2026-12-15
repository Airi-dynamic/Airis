const GiB = 2 ** 30;
/** Reserve the peak simultaneous posting + compression children and their
 * coordinating isolate. Small collections must not hold the largest lease.
 * Counts affect execution policy only; missing legacy counts use the cap. */
export function collectionSearchResources(plan, references, capacity = plan) {
  const grantedWorkers = Math.min(plan.workers, capacity.workers);
  if (!Number.isSafeInteger(grantedWorkers) || grantedWorkers < 4)
    throw Error("parallel search requires at least four slots");
  let records = 0,
    unknown = false;
  for (const ref of references) {
    if (!Number.isSafeInteger(ref.blockCount) || ref.blockCount < 0) unknown = true;
    else records = Math.min(2 ** 30, records + ref.blockCount);
  }
  const available = grantedWorkers - 2;
  const posting = Math.min(
    8,
    Math.floor(available / 2),
    unknown ? 8 : Math.max(1, Math.ceil(records / 16384)),
  );
  const compression = Math.min(plan.compression, posting, available - posting);
  const workers = posting + compression;
  const memoryBytes = Math.min(
    Math.floor(plan.memoryBytes / 4),
    capacity.memoryBytes,
    unknown ? 16 * GiB : 4 * GiB + records * 32768,
  );
  return {
    cpu: workers + 1,
    memoryBytes,
    plan: {
      ...plan,
      workers,
      memoryBytes,
      compression,
      io: Math.max(1, Math.floor(plan.io / 2)),
      searchPostingWorkers: posting,
      searchTextOverlap: true,
    },
  };
}
