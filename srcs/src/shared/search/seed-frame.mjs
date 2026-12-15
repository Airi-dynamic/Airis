/** One independently compressed seed resource, with a bounded table of chunks.
 * The script envelope and its SHA-256 still cover the entire frame. */
export const SEED_FRAME_ENCODING = "chunked-gzip-v1";
export const SEED_FRAME_MAGIC = "AIRISEED1";
const HEADER_BYTES = SEED_FRAME_MAGIC.length + 8;
const ENTRY_BYTES = 8;
const MAX_CHUNKS = 4096;
const MAX_RAW_BYTES = 512 * 2 ** 20;
const MIN_CHUNK = 256 * 2 ** 10;
const MAX_CHUNK = 1024 * 2 ** 10;
const CHUNK_MASK = (1 << 19) - 1;
const WINDOW = 64;

// A deterministic rolling buzhash. Unlike fixed byte offsets, boundaries
// re-synchronize after a local insertion/deletion. Min/max limits bound both
// gzip working sets and the worst-case number of frame entries.
const hashes = new Uint32Array(256);
for (let i = 0; i < hashes.length; i++) {
  let value = Math.imul(i + 1, 0x9e3779b1);
  value ^= value >>> 16;
  value = Math.imul(value, 0x85ebca6b);
  value ^= value >>> 13;
  hashes[i] = value >>> 0;
}

export function seedChunkRanges(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > MAX_RAW_BYTES)
    throw Error("invalid search seed bytes");
  const ranges = [];
  let start = 0,
    fingerprint = 0;
  for (let i = 0; i < bytes.length; i++) {
    fingerprint = ((fingerprint << 1) | (fingerprint >>> 31)) ^ hashes[bytes[i]];
    if (i >= WINDOW) fingerprint ^= hashes[bytes[i - WINDOW]];
    const length = i + 1 - start;
    if (length >= MIN_CHUNK && ((fingerprint & CHUNK_MASK) === 0 || length >= MAX_CHUNK)) {
      ranges.push([start, i + 1]);
      start = i + 1;
    }
  }
  if (start < bytes.length) ranges.push([start, bytes.length]);
  if (ranges.length > MAX_CHUNKS) throw Error("search seed has too many chunks");
  return ranges;
}

/** Decode only a declared frame. Old single-member gzip remains an explicit
 * separate protocol branch, so corrupt or future frames cannot look empty. */
function seedFrameParts(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < HEADER_BYTES) throw Error("invalid search seed frame");
  for (let i = 0; i < SEED_FRAME_MAGIC.length; i++)
    if (bytes[i] !== SEED_FRAME_MAGIC.charCodeAt(i)) throw Error("incompatible search seed frame");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const total = view.getUint32(SEED_FRAME_MAGIC.length, true);
  const count = view.getUint32(SEED_FRAME_MAGIC.length + 4, true);
  if (
    !total ||
    total > MAX_RAW_BYTES ||
    !count ||
    count > MAX_CHUNKS ||
    HEADER_BYTES + count * ENTRY_BYTES > bytes.length
  )
    throw Error("invalid search seed frame table");
  const chunks = [];
  let read = HEADER_BYTES + count * ENTRY_BYTES,
    written = 0;
  for (let i = 0; i < count; i++) {
    const at = HEADER_BYTES + i * ENTRY_BYTES;
    const compressed = view.getUint32(at, true);
    const raw = view.getUint32(at + 4, true);
    if (!compressed || !raw || read + compressed > bytes.length || written + raw > total)
      throw Error("invalid search seed frame entry");
    chunks.push({ bytes: bytes.subarray(read, read + compressed), raw, offset: written });
    read += compressed;
    written += raw;
  }
  if (read !== bytes.length || written !== total)
    throw Error("search seed frame has trailing or missing bytes");
  return { total, chunks };
}

export function decodeSeedFrame(bytes, inflate) {
  if (typeof inflate !== "function") throw Error("invalid search seed frame");
  const { total, chunks } = seedFrameParts(bytes);
  const output = new Uint8Array(total);
  for (const { bytes: packed, raw, offset } of chunks) {
    const chunk = inflate(packed);
    if (!(chunk instanceof Uint8Array) || chunk.length !== raw)
      throw Error("search seed chunk length mismatch");
    output.set(chunk, offset);
  }
  return output;
}
/** One asynchronous decompressor at a time; validation still precedes allocation.
 * Cancellation never turns a partial or corrupt frame into an empty corpus. */
export async function decodeSeedFrameAsync(bytes, inflate, signal) {
  if (typeof inflate !== "function") throw Error("invalid search seed frame");
  signal?.throwIfAborted();
  const { total, chunks } = seedFrameParts(bytes);
  const output = new Uint8Array(total);
  for (const { bytes: packed, raw, offset } of chunks) {
    signal?.throwIfAborted();
    const chunk = await inflate(packed);
    signal?.throwIfAborted();
    if (!(chunk instanceof Uint8Array) || chunk.length !== raw)
      throw Error("search seed chunk length mismatch");
    output.set(chunk, offset);
  }
  return output;
}
