import { getHeapStatistics } from "node:v8";
import { isolateResidentBytes } from "../execution/workers/artifact-memory-ledger.mjs";
import { mapBoundedIO } from "../execution/resources/bounded-io.mjs";
import { WorkBudget } from "../execution/work-budget.mjs";

/** The immutable objects Map is already held by this leaf's R+P. Parallel put
 * calls add an owned Buffer snapshot and may read an existing same-size CAS
 * object to authenticate it. Bound those extra copies by actual remaining
 * admitted bytes, with the hardware IO setting as the descriptor ceiling. */
export async function publishSemanticObjects(store, objects, { admittedWorkerBytes, signal } = {}) {
  const write = async ([hash, bytes]) => {
    signal?.throwIfAborted();
    if ((await store.put(bytes)) !== hash) throw Error("semantic analysis resource identity changed");
  };
  const observed =
    Number.isSafeInteger(admittedWorkerBytes) && admittedWorkerBytes > 0
      ? isolateResidentBytes(getHeapStatistics())
      : null;
  const available = observed === null ? 0 : Math.max(0, admittedWorkerBytes - observed);
  const limit = available > 0 ? store.writeConcurrency : 1;
  if (limit === 1) {
    for (const entry of objects) await write(entry);
    return;
  }
  const capacity = Math.max(1, available);
  // Tiny IO writers already appear in the leaf's real graph observation.
  // Do not add a progress task/timer for every semantic region's local budget.
  const budget = new WorkBudget({ workers: limit, memoryBytes: capacity, observe: false });
  await mapBoundedIO(
    [...objects],
    limit,
    ([hash, bytes]) => {
      // An indivisible object larger than optional slack retains its original
      // serial behavior: it borrows the entire local arena only after others
      // drain. This is neither a new refusal nor an extra parallel allowance.
      const extraBytes = Math.max(1, bytes.length * 2);
      return budget.run(Math.min(capacity, extraBytes), () => write([hash, bytes]));
    },
    { signal, observation: false },
  );
}
