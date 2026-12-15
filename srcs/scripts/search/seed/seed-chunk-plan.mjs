/** Build-only rolling-cut plan. Keep this module out of the reader bundle:
 * changing a compiler accelerator must not invalidate client resources. The
 * independent shared seedChunkRanges() is its byte-for-byte oracle in tests. */
const MAX_CHUNKS = 4096;
const MAX_RAW_BYTES = 512 * 2 ** 20;
const MIN_CHUNK = 256 * 2 ** 10;
const MAX_CHUNK = 1024 * 2 ** 10;
const CHUNK_MASK = (1 << 19) - 1;
const WINDOW = 64;
const COMPARE_BLOCK = 64 * 1024;

const hashes = new Uint32Array(256);
for (let i = 0; i < hashes.length; i++) {
  let value = Math.imul(i + 1, 0x9e3779b1);
  value ^= value >>> 16;
  value = Math.imul(value, 0x85ebca6b);
  value ^= value >>> 13;
  hashes[i] = value >>> 0;
}

function checkSeed(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > MAX_RAW_BYTES)
    throw Error("invalid search seed bytes");
}

/** Retain the rolling state at each cut. Published frames contain only the
 * deterministic ranges and gzip members, never this advisory state. */
export function seedChunkPlan(bytes) {
  checkSeed(bytes);
  const ranges = [];
  const states = [];
  let start = 0,
    fingerprint = 0;
  for (let i = 0; i < bytes.length; i++) {
    fingerprint = ((fingerprint << 1) | (fingerprint >>> 31)) ^ hashes[bytes[i]];
    if (i >= WINDOW) fingerprint ^= hashes[bytes[i - WINDOW]];
    const length = i + 1 - start;
    if (length >= MIN_CHUNK && ((fingerprint & CHUNK_MASK) === 0 || length >= MAX_CHUNK)) {
      ranges.push([start, i + 1]);
      states.push(fingerprint);
      start = i + 1;
    }
  }
  if (start < bytes.length) {
    ranges.push([start, bytes.length]);
    states.push(fingerprint);
  }
  if (ranges.length > MAX_CHUNKS) throw Error("search seed has too many chunks");
  return { ranges, states, scannedBytes: bytes.length, comparedBytes: 0, joined: false };
}

/** Equal prefix/suffix bytes plus an identical post-window cut and rolling
 * state prove all subsequent cuts equal, even after insertion/deletion. */
export function seedChunkPlanAfterEdit(bytes, previousBytes, previous) {
  checkSeed(bytes);
  if (
    !(previousBytes instanceof Uint8Array) ||
    !Array.isArray(previous?.ranges) ||
    !Array.isArray(previous?.states) ||
    previous.ranges.length !== previous.states.length
  )
    return seedChunkPlan(bytes);
  const equalRange = (newFrom, oldFrom, length) => {
    if (Buffer.isBuffer(bytes) && Buffer.isBuffer(previousBytes))
      return bytes
        .subarray(newFrom, newFrom + length)
        .equals(previousBytes.subarray(oldFrom, oldFrom + length));
    for (let i = 0; i < length; i++) if (bytes[newFrom + i] !== previousBytes[oldFrom + i]) return false;
    return true;
  };
  let first = 0;
  const common = Math.min(bytes.length, previousBytes.length);
  while (first + COMPARE_BLOCK <= common && equalRange(first, first, COMPARE_BLOCK)) first += COMPARE_BLOCK;
  while (first < common && bytes[first] === previousBytes[first]) first++;
  if (first === bytes.length && bytes.length === previousBytes.length)
    return {
      ...previous,
      scannedBytes: 0,
      comparedBytes: first,
      joined: true,
      changedStart: first,
      changedEnd: first,
      delta: 0,
    };
  let newLast = bytes.length - 1;
  let oldLast = previousBytes.length - 1;
  while (
    newLast - COMPARE_BLOCK + 1 >= first &&
    oldLast - COMPARE_BLOCK + 1 >= first &&
    equalRange(newLast - COMPARE_BLOCK + 1, oldLast - COMPARE_BLOCK + 1, COMPARE_BLOCK)
  ) {
    newLast -= COMPARE_BLOCK;
    oldLast -= COMPARE_BLOCK;
  }
  while (newLast >= first && oldLast >= first && bytes[newLast] === previousBytes[oldLast]) {
    newLast--;
    oldLast--;
  }
  const changedEnd = newLast + 1;
  const delta = bytes.length - previousBytes.length;
  let affected = 0;
  while (affected < previous.ranges.length && previous.ranges[affected][1] <= first) affected++;
  // Old EOF is not necessarily a natural cut; appends revisit the last range.
  if (affected === previous.ranges.length) affected--;
  const ranges = previous.ranges.slice(0, affected);
  const states = previous.states.slice(0, affected);
  const oldCuts = new Map(previous.ranges.map((range, index) => [range[1], index]));
  let start = affected ? ranges.at(-1)[1] : 0;
  let fingerprint = affected ? states.at(-1) : 0;
  const scanStart = start;
  for (let i = start; i < bytes.length; i++) {
    fingerprint = ((fingerprint << 1) | (fingerprint >>> 31)) ^ hashes[bytes[i]];
    if (i >= WINDOW) fingerprint ^= hashes[bytes[i - WINDOW]];
    const length = i + 1 - start;
    if (length >= MIN_CHUNK && ((fingerprint & CHUNK_MASK) === 0 || length >= MAX_CHUNK)) {
      const end = i + 1;
      ranges.push([start, end]);
      states.push(fingerprint);
      if (end > changedEnd + WINDOW) {
        const oldIndex = oldCuts.get(end - delta);
        if (oldIndex !== undefined && previous.states[oldIndex] === fingerprint) {
          ranges.push(...previous.ranges.slice(oldIndex + 1).map(([from, to]) => [from + delta, to + delta]));
          states.push(...previous.states.slice(oldIndex + 1));
          if (ranges.length > MAX_CHUNKS) throw Error("search seed has too many chunks");
          return {
            ranges,
            states,
            scannedBytes: end - scanStart,
            comparedBytes: first + bytes.length - 1 - newLast,
            joined: true,
            changedStart: first,
            changedEnd,
            delta,
          };
        }
      }
      start = end;
    }
  }
  if (start < bytes.length) {
    ranges.push([start, bytes.length]);
    states.push(fingerprint);
  }
  if (ranges.length > MAX_CHUNKS) throw Error("search seed has too many chunks");
  return {
    ranges,
    states,
    scannedBytes: bytes.length - scanStart,
    comparedBytes: first + bytes.length - 1 - newLast,
    joined: false,
    changedStart: first,
    changedEnd,
    delta,
  };
}
