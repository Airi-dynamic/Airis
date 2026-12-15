/** Position identities are persistent allocations, never recomputed ordinals or
 * content hashes. Exact edit ranges take precedence; file-only changes use
 * unchanged anchors and deterministic neighbouring matches, not quadratic LCS.
 * Ambiguous repeated text without edit events has no knowable physical identity.
 */
const VERSION = 1;
const serialOf = (id) =>
  typeof id === "string" && /^b[0-9a-z]+$/.test(id) ? Number.parseInt(id.slice(1), 36) : NaN;
const compatible = (a, b) => a.kind === b.kind && a.source === b.source;
const signature = (b) => JSON.stringify([b.kind, b.source, b.text]);

function capture(block) {
  if (
    !block ||
    typeof block.text !== "string" ||
    typeof block.kind !== "string" ||
    (block.source !== undefined && typeof block.source !== "string")
  )
    throw Error("invalid block identity input");
  const out = { text: block.text, kind: block.kind, source: block.source ?? "" };
  if (block.start !== undefined || block.end !== undefined) {
    if (
      !Number.isSafeInteger(block.start) ||
      !Number.isSafeInteger(block.end) ||
      block.start < 0 ||
      block.end <= block.start
    )
      throw Error("invalid block source range");
    out.start = block.start;
    out.end = block.end;
  }
  return out;
}

function editMapper(edits) {
  if (!Array.isArray(edits)) throw Error("edits must be an ordered array");
  const rows = [];
  let delta = 0,
    lastEnd = -1,
    lastStart = -1;
  for (const edit of edits) {
    if (
      !Number.isSafeInteger(edit.start) ||
      !Number.isSafeInteger(edit.end) ||
      edit.start < 0 ||
      edit.end < edit.start ||
      edit.start < lastEnd ||
      edit.start <= lastStart ||
      typeof edit.text !== "string"
    )
      throw Error("edits must be ordered, disjoint snapshot UTF-16 ranges");
    rows.push({ start: edit.start, end: edit.end, delta });
    delta += edit.text.length - (edit.end - edit.start);
    if (!Number.isSafeInteger(delta)) throw Error("source mapping overflow");
    lastEnd = edit.end;
    lastStart = edit.start;
  }
  const at = (offset, right) => {
    let lo = 0,
      hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1,
        row = rows[mid];
      if (row.end < offset || (row.end === offset && (right || row.start !== row.end))) lo = mid + 1;
      else hi = mid;
    }
    const row = rows[lo];
    if (row && row.start < offset && offset < row.end) return null;
    return offset + (row?.delta ?? delta);
  };
  return (block) => {
    if (block.start === undefined) return null;
    const start = at(block.start, true),
      end = at(block.end, false);
    return start === null || end === null || end <= start ? null : `${start}:${end}`;
  };
}

// Return monotone anchors in O(n log n), retaining exact identities for moved
// blocks too. Crossing matches only cease to delimit substitution gaps.
function monotone(matches) {
  const tails = [],
    previous = new Int32Array(matches.length).fill(-1);
  for (let i = 0; i < matches.length; i++) {
    let lo = 0,
      hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (matches[tails[mid]][1] < matches[i][1]) lo = mid + 1;
      else hi = mid;
    }
    if (lo) previous[i] = tails[lo - 1];
    tails[lo] = i;
  }
  const result = [];
  for (let i = tails.at(-1); i !== undefined && i >= 0; i = previous[i]) result.push(matches[i]);
  return result.reverse();
}

export function reconcileBlocks(previous, blocks, { document, edits } = {}) {
  if (typeof document !== "string" || !document || !Array.isArray(blocks))
    throw Error("block identity requires document and blocks");
  if (
    previous &&
    (previous.version !== VERSION ||
      previous.document !== document ||
      !Array.isArray(previous.blocks) ||
      !Number.isSafeInteger(previous.nextId) ||
      previous.nextId < 0)
  )
    throw Error("incompatible block identity state");
  const next = blocks.map(capture),
    old = (previous?.blocks ?? []).map(capture);
  let nextId = previous?.nextId ?? 0;
  const identities = new Set();
  for (const [i, row] of (previous?.blocks ?? []).entries()) {
    const serial = serialOf(row.identity);
    if (
      !Number.isSafeInteger(serial) ||
      serial < 0 ||
      serial >= nextId ||
      row.identity !== `b${serial.toString(36)}` ||
      identities.has(row.identity)
    )
      throw Error("invalid/duplicate persistent block identity");
    old[i].identity = row.identity;
    identities.add(row.identity);
  }
  const lazyKeys = (rows) => {
    const values = new Map();
    return (i) => {
      if (!values.has(i)) values.set(i, signature(rows[i]));
      return values.get(i);
    };
  };
  const oldKey = lazyKeys(old),
    newKey = lazyKeys(next);
  const from = new Int32Array(next.length).fill(-1),
    used = new Uint8Array(old.length);
  const counters = { rangeMatches: 0, exactMatches: 0, adjacentMatches: 0, allocated: 0, removed: 0 };
  const bind = (a, b, counter) => {
    if (used[a] || from[b] !== -1) throw Error("duplicate block identity match");
    used[a] = 1;
    from[b] = a;
    counters[counter]++;
  };
  if (edits !== undefined) {
    const map = editMapper(edits),
      ranges = new Map();
    for (let i = 0; i < next.length; i++)
      if (next[i].start !== undefined) {
        const key = `${next[i].start}:${next[i].end}`;
        ranges.set(key, ranges.has(key) ? -1 : i); // nested/equal ranges are ambiguous
      }
    for (let i = 0; i < old.length; i++) {
      const j = ranges.get(map(old[i]));
      if (j !== undefined && j >= 0 && from[j] === -1 && compatible(old[i], next[j]))
        bind(i, j, "rangeMatches");
    }
  }
  let a = 0,
    b = 0;
  while (a < old.length && b < next.length) {
    if (used[a]) {
      a++;
      continue;
    }
    if (from[b] !== -1) {
      b++;
      continue;
    }
    if (oldKey(a) !== newKey(b)) break;
    bind(a++, b++, "exactMatches");
  }
  a = old.length - 1;
  b = next.length - 1;
  while (a >= 0 && b >= 0) {
    if (used[a]) {
      a--;
      continue;
    }
    if (from[b] !== -1) {
      b--;
      continue;
    }
    if (oldKey(a) !== newKey(b)) break;
    bind(a--, b--, "exactMatches");
  }
  const unique = (length, key, matched) => {
    const result = new Map();
    for (let i = 0; i < length; i++) if (!matched(i)) result.set(key(i), result.has(key(i)) ? -1 : i);
    return result;
  };
  const left = unique(old.length, oldKey, (i) => used[i]),
    right = unique(next.length, newKey, (i) => from[i] !== -1);
  for (const [key, i] of left) {
    const j = right.get(key);
    if (i >= 0 && j !== undefined && j >= 0) bind(i, j, "exactMatches");
  }
  const anchors = [
    [-1, -1],
    ...monotone([...from].flatMap((i, j) => (i < 0 ? [] : [[j, i]]))),
    [next.length, old.length],
  ];
  for (let gap = 1; gap < anchors.length; gap++) {
    const [nb, ob] = anchors[gap - 1],
      [ne, oe] = anchors[gap];
    const queues = new Map();
    for (let i = ob + 1; i < oe; i++)
      if (!used[i]) {
        if (!queues.has(oldKey(i))) queues.set(oldKey(i), { rows: [], cursor: 0 });
        queues.get(oldKey(i)).rows.push(i);
      }
    for (let j = nb + 1; j < ne; j++)
      if (from[j] === -1) {
        const queue = queues.get(newKey(j));
        if (queue && queue.cursor < queue.rows.length) bind(queue.rows[queue.cursor++], j, "exactMatches");
      }
    const remainingOld = [],
      remainingNew = [];
    for (let i = ob + 1; i < oe; i++) if (!used[i]) remainingOld.push(i);
    for (let j = nb + 1; j < ne; j++) if (from[j] === -1) remainingNew.push(j);
    if (remainingOld.length === remainingNew.length)
      for (let k = 0; k < remainingOld.length; k++) {
        const i = remainingOld[k],
          j = remainingNew[k];
        if (compatible(old[i], next[j])) bind(i, j, "adjacentMatches");
      }
  }
  const result = next.map((row, i) => {
    if (from[i] >= 0) return { ...row, identity: old[from[i]].identity };
    if (!Number.isSafeInteger(nextId + 1)) throw Error("block identity allocation overflow");
    counters.allocated++;
    return { ...row, identity: `b${(nextId++).toString(36)}` };
  });
  counters.removed = old.length - used.reduce((n, value) => n + value, 0);
  return { state: { version: VERSION, document, nextId, blocks: result }, counters };
}
