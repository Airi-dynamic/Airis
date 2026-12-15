/** Authenticate the published flat resource closure with bounded IO. A missing
 * body resumes its ordinary producer; all started reads settle before failure. */
export async function minimapResourcesPresent(store, references, signal) {
  for (let from = 0; from < references.length; from += 32) {
    signal?.throwIfAborted();
    const settled = await Promise.allSettled(references.slice(from, from + 32).map((ref) => store.has(ref)));
    const failed = settled.find((row) => row.status === "rejected");
    if (failed) throw failed.reason;
    if (settled.some((row) => !row.value)) return false;
  }
  signal?.throwIfAborted();
  return true;
}
