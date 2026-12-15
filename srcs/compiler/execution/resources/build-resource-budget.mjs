import { documentResources } from "../../document/input/document-resources.mjs";

/** Small batches reserve their admitted document wave and coordinator/index
 * space. Large waves retain the configured graph budget for nested leaves;
 * the graph's leaf heaps must not be silently omitted from host accounting. */
export function productionWorkloadBudget(
  plan,
  documents,
  { minimumBytes, retainedBytes = 0, workerCache, env = process.env } = {},
) {
  const wave = documents
    .map(
      (document) =>
        documentResources(document.bytes, plan, {
          taskGraph: false,
          inputOverheadBytes: document.inputOverheadBytes ?? 0,
        }).memoryBytes,
    )
    .sort((a, b) => b - a)
    .slice(0, plan.workers)
    .reduce((sum, bytes) => sum + bytes, 0);
  const tasks = documents.map((document) => ({
    ...documentResources(document.bytes, plan, {
      taskGraph: false,
      incrementalSyntax: Boolean(workerCache),
      inputOverheadBytes: document.inputOverheadBytes ?? 0,
    }),
    preferredInput: document.preferredInput,
  }));
  const required = workerCache
    ? Math.max(2 ** 30 + wave, workerCache.minimumBytesFor(tasks, { baseBytes: 2 ** 30 }))
    : retainedBytes + 2 ** 30 + wave;
  if (required >= 8 * 2 ** 30 || env.AIRI_COMPILER_TASK_GRAPH === "1") return plan.memoryBytes;
  return Math.min(plan.memoryBytes, Math.max(minimumBytes ?? 0, required));
}

/** An explicit top-level execution budget. Child AIRI_COMPILER_RESOURCES is
 * an internal phase contract and must never be mistaken for this override. */
export function buildResourceBudget(plan, encoded) {
  if (encoded === undefined) return plan;
  const requested = JSON.parse(encoded);
  if (!requested || typeof requested !== "object" || Array.isArray(requested))
    throw Error("build budget must be an object");
  const keys = ["workers", "memoryBytes", "io", "compression"];
  for (const [name, value] of Object.entries(requested)) {
    if (!keys.includes(name) || !Number.isSafeInteger(value) || value < 1)
      throw Error("invalid build budget: " + name);
  }
  const result = { ...plan, ...requested };
  if (result.workers > plan.hardware.cpu || result.memoryBytes > plan.hardware.memoryBytes)
    throw Error("build budget exceeds detected hardware or cgroup limits");
  result.compression = Math.min(result.compression, result.workers);
  result.retainedWorkerBytes = Math.min(
    result.retainedWorkerBytes,
    Math.floor(result.memoryBytes / result.workers),
  );
  if (result.retainedLargeWorkerBytes)
    result.retainedLargeWorkerBytes = Math.min(result.retainedLargeWorkerBytes, result.memoryBytes);
  return result;
}
