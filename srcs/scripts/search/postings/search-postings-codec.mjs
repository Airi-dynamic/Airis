// Synchronous encoding finishes the string before another call can reuse
// this scratch space. Retain at most 1 MiB; exceptional huge lists use a
// temporary buffer so one outlier cannot pin a large heap forever.
let scratch = Buffer.allocUnsafe(4096);
const MAX_SCRATCH_BYTES = 1024 * 1024;

/** Sorted IDs are delta encoded once. Older readers already support
 * plain postings and filter hidden occurrences during text verification. */
export function packPostings(ids) {
  const capacity = ids.length * 5;
  if (capacity > scratch.length && capacity <= MAX_SCRATCH_BYTES)
    scratch = Buffer.allocUnsafe(Math.min(MAX_SCRATCH_BYTES, Math.max(capacity, scratch.length * 2)));
  const buffer = capacity > scratch.length ? Buffer.allocUnsafe(capacity) : scratch;
  let offset = 0,
    previous = 0;
  for (const id of ids) {
    if (!Number.isSafeInteger(id) || id < previous || id > 0x7fffffff)
      throw Error("posting IDs must be ordered signed-32-bit nonnegative integers");
    let delta = id - previous;
    previous = id;
    while (delta >= 128) {
      buffer[offset++] = (delta & 127) | 128;
      delta >>>= 7;
    }
    buffer[offset++] = delta;
  }
  return buffer.toString("base64", 0, offset);
}
