/** Read checkpoints and plan work within one frozen document. A provider
 * opts into independent actions and, separately, a native batch transport.
 * All other operations remain in the ordered, scope-aware relation loop. */
export function createPositionReader({ count, describe, read, plan, request, collect }) {
  if (!plan)
    return async (index) => {
      const position = describe(index);
      return { ...position, cached: await read(position.start), parallel: null };
    };
  const pending = new Map();
  return async (index) => {
    if (pending.has(index)) return pending.get(index);
    pending.clear();
    const queries = [];
    const limit = Math.min(count, index + plan.width);
    for (let at = index; at < limit; at++) {
      const position = describe(at);
      const cached = await read(position.start);
      const row = { ...position, cached, parallel: cached ? null : {} };
      pending.set(at, row);
      if (cached) continue;
      for (const [action, method] of plan.actions) {
        if (action === "implementations" && !position.allowImplementations) continue;
        queries.push({ method: "textDocument/" + method, params: position.params, action, at });
      }
    }
    if (queries.length) {
      let captures;
      if (plan.capture) captures = await collect(plan.capture, queries);
      else {
        // Drain the whole group even after a failure. A late rejection must
        // never escape shutdown or turn into an empty semantic answer.
        const results = await Promise.allSettled(queries.map(async (query) => request(query)));
        const failure = results.find((result) => result.status === "rejected");
        if (failure) throw failure.reason;
        captures = results.map((result) => result.value);
      }
      for (const [i, query] of queries.entries()) pending.get(query.at).parallel[query.action] = captures[i];
    }
    return pending.get(index);
  };
}
