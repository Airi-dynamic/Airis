import { batchObservation } from "../../../platform/task-adapters.mjs";
/** Ordered, bounded IO with failure/cancellation admission and writer drain. */
export async function mapBoundedIO(items, limit, visit, { signal, observation } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw Error("invalid IO concurrency");
  signal?.throwIfAborted();
  const results = new Array(items.length);
  const probe = observation || items.length >= 64 ? batchObservation(items.length, observation ?? {}) : null;
  let cursor = 0,
    failed = false,
    failure;
  const lane = async () => {
    while (!failed && cursor < items.length) {
      const index = cursor++;
      const finish = probe?.enter(items[index], index);
      try {
        signal?.throwIfAborted();
        results[index] = await visit(items[index], index);
        finish?.();
      } catch (error) {
        finish?.(error);
        if (!failed) {
          failed = true;
          failure = error;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(items.length, limit) }, lane));
  probe?.end(failed);
  if (failed) throw failure;
  signal?.throwIfAborted();
  return results;
}

/** Keep the entire reorder window bounded, including completed results waiting
 * behind an earlier item. Consumers see input order and own each result after
 * handoff; no full-size result array is retained by this adapter. */
export async function consumeBoundedIO(items, limit, visit, consume, { signal } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw Error("invalid IO concurrency");
  signal?.throwIfAborted();
  const pending = new Map();
  let next = 0,
    failed = false,
    failure,
    peak = 0,
    consumed = 0;
  const fail = (error) => {
    if (!failed) {
      failed = true;
      failure = error;
    }
  };
  const admit = () => {
    while (!failed && next < items.length && pending.size < limit) {
      signal?.throwIfAborted();
      const index = next++;
      const job = Promise.resolve()
        .then(() => {
          signal?.throwIfAborted();
          return visit(items[index], index);
        })
        .then(
          (value) => ({ value }),
          (error) => {
            fail(error);
            return null;
          },
        );
      pending.set(index, job);
      peak = Math.max(peak, pending.size);
    }
  };
  try {
    admit();
    for (let index = 0; index < items.length; index++) {
      const result = await pending.get(index);
      if (failed) throw failure;
      signal?.throwIfAborted();
      await consume(result.value, index);
      consumed++;
      pending.delete(index);
      if (failed) throw failure;
      admit();
    }
    signal?.throwIfAborted();
    return { admitted: next, consumed, peakPending: peak };
  } catch (error) {
    fail(error);
    await Promise.all(pending.values());
    throw failure;
  }
}
