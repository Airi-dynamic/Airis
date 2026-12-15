import { mapBoundedIO } from "../../execution/resources/bounded-io.mjs";
import { runWorkerTask } from "../../execution/workers/run-worker-task.mjs";
import { recordSemanticObject } from "../../storage/storage-observation.mjs";
import { navigationBundleRetainer } from "../recovery/navigation-bundle-retention.mjs";

const workerURL = new URL("./navigation-checkpoint-worker.mjs", import.meta.url);
const parallelTreeBytes = 128 * 2 ** 20;

export async function verifyCheckpointFiles(store, { trees, packs }, { concurrency, signal, onObject }) {
  const missing = new Error("navigation checkpoint object unavailable");
  const reader = navigationBundleRetainer(async (hash) => {
    signal?.throwIfAborted();
    const bytes = await store.getAuthenticated(hash);
    if (!bytes) throw missing;
    onObject?.(hash);
    return bytes;
  });
  try {
    await mapBoundedIO(trees, concurrency, (tree) => reader.tree(tree), { signal });
  } catch (error) {
    if (error === missing) return false;
    throw error;
  }
  const available = await mapBoundedIO(
    packs,
    concurrency,
    async (hash) => {
      if (!(await store.has(hash))) return false;
      onObject?.(hash);
      return true;
    },
    { signal },
  );
  return !available.includes(false);
}

export async function restoreCheckpointFiles(store, { trees, packs }, { concurrency, signal, execution }) {
  trees = trees.filter(Boolean);
  const lanes = Math.min(execution?.workers ?? 1, concurrency, 8);
  if (lanes < 2 || trees.reduce((bytes, tree) => bytes + tree.bytes, 0) < parallelTreeBytes) {
    return { valid: await verifyCheckpointFiles(store, { trees, packs }, { concurrency, signal }) };
  }

  const treeLanes = Math.min(trees.length, Math.floor(lanes / 2));
  const packLanes = Math.min(packs.length, lanes - treeLanes);
  const jobs = Array.from({ length: treeLanes + packLanes }, () => ({ trees: [], packs: [] }));
  trees.sort((a, b) => b.bytes - a.bytes);
  for (const [index, tree] of trees.entries()) jobs[index % treeLanes].trees.push(tree);
  for (const [index, hash] of packs.entries()) jobs[treeLanes + (index % packLanes)].packs.push(hash);

  // Use the existing NAV lease. The caller retires it only after each worker
  // has exited, including on cancellation or an unauthenticated cache object.
  const results = await mapBoundedIO(
    jobs,
    lanes,
    (job, order) =>
      execution.runCpu(
        () =>
          runWorkerTask(
            workerURL,
            { root: store.root, ...job, concurrency: Math.floor(concurrency / jobs.length) },
            { signal },
          ),
        order,
      ),
    { signal },
  );
  for (const result of results) {
    for (const hash of result.objects) recordSemanticObject(store.root, hash);
    for (const [field, count] of Object.entries(result.readMetrics)) store.readMetrics[field] += count;
  }
  return { valid: results.every((result) => result.valid), workers: jobs.length };
}
