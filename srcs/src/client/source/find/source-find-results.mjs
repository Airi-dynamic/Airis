import { logicalRangeRows, logicalRangeByExtent } from "../../../shared/logical/logical-range.mjs";
import { readLogicalStatePage } from "../../logical/state/logical-state-store.ts";

export const SOURCE_MATCH_RUNS = "airi-source-match-runs/1";
const roots = new WeakMap();
const read = (signal) => (ref) => readLogicalStatePage(ref, signal);
const expand = (run, slot) => {
  const [first, width, stride, , base] = run.value,
    start = first + slot * stride;
  return { ordinal: base + slot, value: [start, start + width] };
};
const cache = (result) => {
  let entries = roots.get(result);
  if (!entries) roots.set(result, (entries = new Map()));
  return entries;
};
const remember = (result, row) => {
  const entries = cache(result);
  entries.delete(row.ordinal);
  entries.set(row.ordinal, row);
  if (entries.size > 8) entries.delete(entries.keys().next().value);
  return row;
};
async function runAt(result, ordinal, signal) {
  const known = cache(result).get(ordinal);
  if (known) return remember(result, known);
  for await (const row of logicalRangeRows(result.root, read(signal), {
    from: ordinal,
    to: ordinal + 1,
    signal,
  }))
    return remember(result, row);
  return null;
}

/** The generic directory keeps source-byte extents. Only the leaf value is a
 * lossless arithmetic run; every occurrence retains its independent ordinal. */
export async function sourceFindRow(result, ordinal, signal) {
  if (ordinal < 0 || ordinal >= result.count) return null;
  if (result.encoding !== SOURCE_MATCH_RUNS) {
    for await (const row of logicalRangeRows(result.root, read(signal), {
      from: ordinal,
      to: ordinal + 1,
      signal,
    }))
      return row;
    return null;
  }
  let neighbour;
  for (const row of cache(result).values()) {
    const [, , , count, base] = row.value;
    if (ordinal >= base && ordinal < base + count) return expand(row, ordinal - base);
    if (ordinal === base - 1 && row.ordinal > 0) neighbour = row.ordinal - 1;
    else if (ordinal === base + count && row.ordinal + 1 < result.root.count) neighbour = row.ordinal + 1;
  }
  const index = ordinal === 0 ? 0 : ordinal === result.count - 1 ? result.root.count - 1 : neighbour;
  if (index !== undefined) {
    const row = await runAt(result, index, signal);
    if (row) return expand(row, ordinal - row.value[4]);
  }
  let low = 0,
    high = result.root.count;
  while (low < high) {
    signal.throwIfAborted();
    const middle = Math.floor((low + high) / 2),
      row = await runAt(result, middle, signal),
      [, , , count, base] = row.value;
    if (ordinal < base) high = middle;
    else if (ordinal >= base + count) low = middle + 1;
    else return expand(row, ordinal - base);
  }
  return null;
}

export async function sourceFindNear(result, point, signal) {
  if (!result.count) return null;
  for await (const row of logicalRangeByExtent(
    result.root,
    read(signal),
    Math.max(0, point),
    Math.max(0, point) + 1,
    signal,
  )) {
    if (result.encoding !== SOURCE_MATCH_RUNS) return row;
    remember(result, row);
    const [first, , stride, count] = row.value,
      slot = stride ? Math.max(0, Math.min(count - 1, Math.floor((point - first) / stride))) : 0;
    return expand(row, slot);
  }
  return sourceFindRow(result, result.count - 1, signal);
}

export async function* sourceFindRange(result, from, to, signal) {
  for await (const row of logicalRangeByExtent(result.root, read(signal), from, to, signal)) {
    if (result.encoding !== SOURCE_MATCH_RUNS) {
      yield row;
      continue;
    }
    remember(result, row);
    const [first, , stride, count] = row.value,
      start = stride ? Math.max(0, Math.floor((from - first) / stride)) : 0,
      end = stride ? Math.min(count, Math.ceil((to - first) / stride)) : 1;
    for (let slot = start; slot < end; slot++) {
      signal.throwIfAborted();
      yield expand(row, slot);
    }
  }
}

export async function* sourceFindRows(result, signal) {
  for await (const row of logicalRangeRows(result.root, read(signal), { signal })) {
    if (result.encoding !== SOURCE_MATCH_RUNS) yield row;
    else {
      remember(result, row);
      for (let slot = 0; slot < row.value[3]; slot++) {
        signal.throwIfAborted();
        yield expand(row, slot);
      }
    }
  }
}
