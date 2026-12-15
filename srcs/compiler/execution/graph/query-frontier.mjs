import { ioConcurrency } from "../execution-access.mjs";

/** Only pure query work runs ahead. Pass observations, occurrence mutations and
 * errors remain in source order. Completed work still occupies its frontier
 * slot, so a slow first query cannot retain an unbounded tail of results. */
export async function consumeQueryFrontier(items, prepare, query, consume, { signal } = {}) {
  signal?.throwIfAborted();
  const limit = ioConcurrency(items.length),
    pending = new Map();
  let next = 0,
    failed = false;
  const admit = () => {
    while (!failed && next < items.length && pending.size < limit) {
      const index = next++,
        item = items[index];
      let state;
      try {
        signal?.throwIfAborted();
        state = prepare(item);
      } catch (error) {
        failed = true;
        pending.set(index, { preparationError: error });
        break;
      }
      const result = Promise.resolve()
        .then(() => {
          signal?.throwIfAborted();
          return query(item, state);
        })
        .then(
          (value) => ({ value }),
          (error) => {
            failed = true;
            return { error };
          },
        );
      pending.set(index, { state, result });
    }
  };
  try {
    admit();
    for (let index = 0; index < items.length; index++) {
      const entry = pending.get(index);
      if (Object.hasOwn(entry, "preparationError")) throw entry.preparationError;
      signal?.throwIfAborted();
      await consume(items[index], entry.state, async () => {
        const result = await entry.result;
        if (Object.hasOwn(result, "error")) throw result.error;
        return result.value;
      });
      pending.delete(index);
      admit();
    }
    signal?.throwIfAborted();
  } finally {
    // Rejections have handlers from admission. Join actual query publication,
    // even when an earlier Pass/observer fails or the caller is cancelled.
    await Promise.all([...pending.values()].map((entry) => entry.result));
  }
}
