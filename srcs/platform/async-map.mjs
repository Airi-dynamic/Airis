/** Ordered async map. A host may attach progress observations; scheduling
 * policy and machine discovery never enter the semantic caller's imports. */
export async function mapPoolCore(items, limit, worker, { probe } = {}) {
  const list = Array.isArray(items) ? items : [...items],
    results = new Array(list.length);
  if (!list.length) {
    probe?.end();
    return results;
  }
  let next = 0;
  const errors = [];
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, list.length)) }, async () => {
      for (;;) {
        const index = next++;
        if (index >= list.length) return;
        const finish = probe?.enter(list[index], index);
        try {
          results[index] = await worker(list[index], index);
          finish?.();
        } catch (error) {
          finish?.(error);
          errors.push({ index, error });
        }
      }
    }),
  );
  probe?.end(errors.length > 0);
  if (errors.length) {
    errors.sort((a, b) => a.index - b.index);
    throw new AggregateError(
      errors.map((item) => item.error),
      errors.map((item) => item.error.message).join("\n"),
    );
  }
  return results;
}
