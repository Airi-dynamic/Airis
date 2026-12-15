// Reader-owned compiler deltas are separate from fold/source-toggle projections.
// Editing only records bounded operations; the seed is decoded on search demand.
// Dev patch transport and the reader may be independently bundled. The host
// element owns this state so both bundles observe the same generation.
import { parseInlineSearchSeed } from "../wire/inline-payload.mjs";
import { SEARCH_SEED_TREE_ENCODING } from "./search-seed-tree.mjs";
import {
  SEARCH_SEED_COMPOSITION_ENCODING,
  SEARCH_SEED_COMPOSITION_V2_ENCODING,
} from "./search-seed-composition.mjs";
const stateKey = Symbol.for("airi.page-search.compiler-deltas");
const states = {
  get: (host) => host[stateKey],
  set: (host, value) => {
    host[stateKey] = value;
  },
};
const identity = (host) => host.dataset.seedDigest || host.textContent || "";
export const resetPageSearchSeed = (host) => {
  delete host[stateKey];
};
const invalid = () => Error("页内增量索引与基线不一致");
export function stagePageSearchDelta(host, changes, sections) {
  if (!host || !Array.isArray(changes) || !Array.isArray(sections)) throw invalid();
  const key = identity(host),
    old = states.get(host);
  const state = old?.key === key ? old : { key, pending: [], text: null };
  if (state.pending.length >= 128) throw Error("页内索引待处理代际过多，请先载入搜索或页面");
  let end = 0;
  const operations = changes.map((change) => {
    if (
      !Number.isSafeInteger(change.at) ||
      change.at < end ||
      !Array.isArray(change.remove) ||
      !Array.isArray(change.upsert) ||
      change.remove.some((id) => typeof id !== "string")
    )
      throw invalid();
    end = change.at + change.remove.length;
    const upsert = change.upsert.map((row) => {
      if (
        !row ||
        typeof row.id !== "string" ||
        typeof row.txt !== "string" ||
        !Number.isSafeInteger(row.s) ||
        row.s < 0 ||
        row.s >= sections.length
      )
        throw invalid();
      return Object.freeze({ ...row, ...(row.a ? { a: Object.freeze([...row.a]) } : {}) });
    });
    return Object.freeze({
      at: change.at,
      remove: Object.freeze([...change.remove]),
      upsert: Object.freeze(upsert),
    });
  });
  const next = {
    ...state,
    pending: operations.length ? [...state.pending, Object.freeze(operations)] : state.pending,
    sections: sections.map((section) => ({
      ...section,
      crumb: section.crumb ? [...section.crumb] : undefined,
    })),
  };
  return {
    valid: () => identity(host) === key && states.get(host) === old,
    commit: () => {
      if (identity(host) !== key || states.get(host) !== old) throw invalid();
      states.set(host, next);
    },
  };
}
/** The same checked operations serve an inline corpus and a lazily loaded
 * current-block corpus. This runs on actual search demand, never at boot. */
export function applyPageSearchChanges(value, batches, sections) {
  if (!Array.isArray(batches) || !Array.isArray(sections)) throw invalid();
  if (![1, 2].includes(value.v) || !Array.isArray(value.b)) throw invalid();
  let rows = value.b;
  for (const operations of batches) {
    let cursor = 0;
    const next = [];
    // Offsets refer to the prior snapshot, not a partially modified row array.
    // This also preserves duplicate text IDs that move between contributions.
    for (const operation of operations) {
      if (
        operation.at + operation.remove.length > rows.length ||
        operation.remove.some((id, i) => rows[operation.at + i]?.id !== id)
      )
        throw invalid();
      for (; cursor < operation.at; cursor++) next.push(rows[cursor]);
      next.push(...operation.upsert);
      cursor += operation.remove.length;
    }
    for (; cursor < rows.length; cursor++) next.push(rows[cursor]);
    rows = next;
  }
  // A changed text snapshot no longer proves the delivered dictionary. The
  // Worker can rebuild it on the next actual Latin approximation; carrying an
  // old dictionary could crowd a newly authored word out of typo expansion.
  const { lexicon: _lexicon, ...metadata } = value;
  return { ...metadata, sections, b: rows };
}
/** A delta keeps its authenticated prior-row coordinates while consuming the
 * same seed a page at a time. Removed IDs are verified before replacement;
 * no intermediate generation needs a second whole-document row array. */
export async function* applyPageSearchRowChanges(rows, operations, signal) {
  if (!Array.isArray(operations)) throw invalid();
  const input = rows[Symbol.asyncIterator]();
  let ordinal = 0;
  try {
    for (const operation of operations) {
      if (
        !Number.isSafeInteger(operation?.at) ||
        operation.at < ordinal ||
        !Array.isArray(operation.remove) ||
        !Array.isArray(operation.upsert)
      )
        throw invalid();
      while (ordinal < operation.at) {
        signal.throwIfAborted();
        const next = await input.next();
        if (next.done) throw invalid();
        ordinal++;
        yield next.value;
      }
      for (const id of operation.remove) {
        signal.throwIfAborted();
        const next = await input.next();
        if (typeof id !== "string" || next.done || next.value.id !== id) throw invalid();
        ordinal++;
      }
      for (const row of operation.upsert) {
        signal.throwIfAborted();
        yield row;
      }
    }
    for (;;) {
      signal.throwIfAborted();
      const next = await input.next();
      if (next.done) break;
      yield next.value;
    }
  } finally {
    await input.return?.();
  }
}
export function projectPageSearchSeed(host, text) {
  const state = states.get(host);
  if (!state || state.key !== identity(host)) return text;
  if (!state.pending.length) return state.text ?? text;
  const current = state.text ?? text;
  let result;
  if (
    [SEARCH_SEED_TREE_ENCODING, SEARCH_SEED_COMPOSITION_ENCODING, SEARCH_SEED_COMPOSITION_V2_ENCODING].some(
      (encoding) => current.startsWith('{"encoding":' + JSON.stringify(encoding) + ","),
    )
  ) {
    const descriptor = JSON.parse(current);
    result = JSON.stringify({
      ...descriptor,
      deltas: [...(descriptor.deltas ?? []), ...state.pending],
      sections: state.sections,
    });
  } else
    result = JSON.stringify(
      applyPageSearchChanges(parseInlineSearchSeed(current), state.pending, state.sections),
    );
  states.set(host, { ...state, text: result, pending: [] });
  return result;
}
