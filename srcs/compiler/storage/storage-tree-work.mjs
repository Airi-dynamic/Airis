/** Host storage chooses concurrency. Tree shape, bytes and addresses do not
 * depend on this execution hint; in-memory/library stores remain serial. */
export function storageTreeParallelism(store, value = store.writeConcurrency ?? 1) {
  if (!Number.isSafeInteger(value) || value < 1) throw Error("invalid storage tree concurrency");
  return value;
}

/** Divide a fixed budget between independent subtrees. Drain both branches
 * even on failure before the caller releases its publication/semantic lease. */
export async function storageTreeChildren(budget, left, right) {
  if (!Number.isSafeInteger(budget) || budget < 1) throw Error("invalid storage tree concurrency");
  if (budget === 1) return [await left(1), await right(1)];
  const first = Math.floor(budget / 2);
  const results = await Promise.allSettled([
    Promise.resolve().then(() => left(first)),
    Promise.resolve().then(() => right(budget - first)),
  ]);
  for (const result of results) if (result.status === "rejected") throw result.reason;
  return results.map((result) => result.value);
}
