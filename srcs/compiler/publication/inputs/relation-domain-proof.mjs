/** Static integrity subproofs, not native answer equivalence. Every invocation
 * resolves the symbol and target-file membership through its current root.
 * Only immutable relation pages and their exact target bytes are reusable.
 * Empty/small answers do not manufacture a proof file per symbol. */
import { digest, keyOf } from "../../storage/content-identity.mjs";
import { assertByteDomain } from "../../semantic/blocks/semantic-byte-domain.mjs";
const actions = ["definitions", "declarations", "typeDefinitions", "implementations", "references"];
const retained = new WeakMap();
// The outer lease still checks known scrub failure. Successfully decoded
// immutable proof values can be retained while this bounded worker lives.
async function prove(memo, options) {
  const key = keyOf(options.kind, options.verifier, options.inputs);
  let cache = retained.get(memo);
  if (!cache) {
    cache = { values: new Map(), bytes: 0 };
    retained.set(memo, cache);
  }
  const prior = cache.values.get(key);
  if (prior) {
    cache.values.delete(key);
    cache.values.set(key, prior);
    memo.metrics.relationMemoryHits = (memo.metrics.relationMemoryHits ?? 0) + 1;
    return { ...prior.result, status: "memory-reused" };
  }
  const result = await memo.prove(options),
    bytes = Buffer.byteLength(JSON.stringify(result.value));
  // Concurrent callers may have shared the same pending ProofMemo operation.
  // Charge that completed value once, not once per waiter.
  if (cache.values.has(key)) return result;
  if (bytes <= 32 * 1024 * 1024) {
    cache.values.set(key, { result, bytes });
    cache.bytes += bytes;
    while (cache.bytes > 32 * 1024 * 1024 || cache.values.size > 8192) {
      const oldest = cache.values.keys().next().value;
      cache.bytes -= cache.values.get(oldest).bytes;
      cache.values.delete(oldest);
    }
  }
  return result;
}
const validateState = (state, count) => {
  if (
    !["result", "queried-empty", "unsupported", "out-of-scope"].includes(state) ||
    (state === "result" && count === 0) ||
    (["queried-empty", "unsupported"].includes(state) && count !== 0)
  )
    throw Error("unverified or inconsistent navigation query state");
};
async function enumerate(relation, state, reader, budget) {
  let pages = 0,
    after;
  const cursors = new Set(),
    items = [];
  do {
    if (++pages + items.length > budget) throw Error("delivered relation domain audit budget exhausted");
    const page = Array.isArray(relation)
      ? { items: relation, after: null }
      : await reader.list(relation, { after });
    if (!Array.isArray(page.items)) throw Error("invalid navigation relation page");
    for (const item of page.items) {
      if (!item?.file) throw Error("navigation target lacks file identity");
      items.push([item.file, item.start, item.end]);
    }
    if (pages + items.length > budget) throw Error("delivered relation domain audit budget exhausted");
    after = page.after;
    if (after != null) {
      if (cursors.has(after)) throw Error("cyclic relation pagination");
      cursors.add(after);
    }
  } while (after != null);
  validateState(state, items.length);
  return { schema: "RelationPagesDomain/1", state, pages, items };
}
export async function proveRelationDomain({
  memo,
  verifier,
  reader,
  index,
  symbol,
  action,
  budget,
  sourceCache,
}) {
  if (
    !actions.includes(action) ||
    typeof symbol !== "string" ||
    !symbol ||
    !Number.isSafeInteger(budget) ||
    budget < 1
  )
    throw Error("invalid relation domain proof inputs");
  return memo.store.withLease(async () => {
    const root = await reader.read(index),
      ref = await reader.lookup(root.symbols, symbol);
    if (!ref) throw Error("Symbol missing from immutable index");
    const record = ref.tag === "symbol-record" ? ref : await reader.read(ref);
    const relation = record[action],
      state = record.relationStatus?.[action] ?? record.capabilities?.[action] ?? "legacy-unverified";
    if (["failed", "error"].includes(state)) throw Error("failed navigation query in delivered domain");
    const pageOptions = {
      kind: "relation-page-domain",
      verifier,
      inputs: { relation, state, budget },
      accept: (value) =>
        value?.schema === "RelationPagesDomain/1" &&
        value.state === state &&
        Array.isArray(value.items) &&
        Number.isSafeInteger(value.pages) &&
        value.pages > 0 &&
        value.pages + value.items.length <= budget,
      run: () => enumerate(relation, state, reader, budget),
    };
    const pageResult = Array.isArray(relation)
      ? { value: await pageOptions.run() }
      : await prove(memo, pageOptions);
    const page = pageResult.value,
      steps = page.pages + page.items.length;
    if (!page.items.length)
      return {
        status: "verified-empty",
        value: { schema: "RelationTargetDomain/1", query: { symbol, state, count: 0 }, steps, sources: [] },
      };
    // Recheck membership on the new root, including previously present files
    // becoming absent. Window refs also bind the delivered reconstruction and
    // its page count, not merely equal source text.
    const descriptors = new Map();
    for (const [file] of page.items)
      if (!descriptors.has(file)) descriptors.set(file, await reader.file(index, file));
    const targets = [...descriptors].map(([file, d]) => ({
      file,
      hash: d.hash,
      bytes: d.bytes,
      windows: d.windows ?? null,
    }));
    const run = async () => {
      let work = steps;
      const summaries = [],
        bytesByFile = new Map();
      const tick = () => {
        if (++work > budget) throw Error("delivered relation domain audit budget exhausted");
      };
      for (const [file, descriptor] of descriptors) {
        const proven = sourceCache?.get(index, file, descriptor);
        let bytes, windows;
        if (proven) {
          ({ bytes, windows } = proven);
          for (let n = 0; n < windows; n++) tick();
        } else {
          const parts = [];
          let end = 0;
          while (end < descriptor.bytes) {
            tick();
            const source = await reader.query({ op: "source", index, file, offset: end }),
              part = Buffer.from(source.text, "utf8");
            if (
              source.start !== end ||
              source.end - source.start !== part.length ||
              source.end <= end ||
              source.end > descriptor.bytes
            )
              throw Error("invalid delivered source window");
            parts.push(part);
            end = source.end;
          }
          bytes = Buffer.concat(parts);
          windows = parts.length;
          if (bytes.length !== descriptor.bytes || digest(bytes) !== descriptor.hash)
            throw Error("delivered source content differs from file identity");
          sourceCache?.set(index, file, descriptor, { bytes, windows });
        }
        bytesByFile.set(file, bytes);
        summaries.push({ file, hash: descriptor.hash, bytes: descriptor.bytes, windows });
      }
      for (const [file, start, end] of page.items)
        assertByteDomain(bytesByFile.get(file), start, end, { point: true });
      return { schema: "RelationTargetCoordinates/1", steps, sources: summaries };
    };
    // Small edges are cheaper to check than to persist. Large repeated domains
    // amortize a proof keyed by their relation and exact selected target inputs.
    // Legacy descriptors lacking a window identity retain their root dependency.
    const options = {
      kind: "relation-target-coordinates",
      verifier,
      inputs: {
        pages: pageResult.key ?? keyOf(page),
        targets,
        budget,
        ...(targets.some((t) => !t.windows) ? { legacyIndex: index } : {}),
      },
      accept: (value) =>
        value?.schema === "RelationTargetCoordinates/1" &&
        value.steps === steps &&
        Array.isArray(value.sources) &&
        value.sources.length === targets.length,
      run,
    };
    const result =
      page.items.length >= 64 ? await prove(memo, options) : { status: "verified-small", value: await run() };
    return {
      ...result,
      value: {
        ...result.value,
        schema: "RelationTargetDomain/1",
        query: { symbol, state, count: page.items.length },
      },
    };
  });
}
