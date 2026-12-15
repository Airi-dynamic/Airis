import { Buffer } from "node:buffer";

// One fixed allocation contains payloads, hashes, lookup offsets and sorting
// scratch. Writers grow payloads forward and 48-byte descriptors backward.
const HEADER_BYTES = 2048;
const DESCRIPTOR_BYTES = 48;
const COMPACT_DESCRIPTOR_BYTES = 40;
const OPEN = 0,
  SEALED = 1,
  CLOSED = 2;
const USED = 0x80000000;
const hashPattern = /^[a-f0-9]{64}$/u;

function views(buffer) {
  if (
    !(buffer instanceof SharedArrayBuffer) ||
    buffer.byteLength < HEADER_BYTES + DESCRIPTOR_BYTES ||
    buffer.byteLength >= 2 ** 31 ||
    buffer.byteLength % 8
  )
    throw Error("invalid navigation capture capacity");
  return {
    buffer,
    bytes: new Uint8Array(buffer),
    words: new Uint32Array(buffer),
    state: new Int32Array(buffer, 0, 1),
    allocation: new BigUint64Array(buffer, 8, 1),
    overflow: new BigUint64Array(buffer, 16, 2),
  };
}

/** Only private authenticated edge readers may write. Publication is delayed
 * until every kernel has succeeded and all writer isolates have joined. */
export function createNavigationCaptureWriter(buffer) {
  const v = views(buffer),
    capacity = buffer.byteLength;
  return (hash, payload) => {
    if (Atomics.load(v.state, 0) !== OPEN) return false;
    if (!hashPattern.test(hash) || !(payload instanceof Uint8Array) || !payload.byteLength)
      throw Error("invalid authenticated navigation capture");
    const length = payload.byteLength;
    const overflow = () => {
      Atomics.add(v.overflow, 0, 1n);
      Atomics.add(v.overflow, 1, BigInt(length));
      return false;
    };
    if (length >= USED || length > capacity - HEADER_BYTES - DESCRIPTOR_BYTES) return overflow();
    let before = Atomics.load(v.allocation, 0),
      offset,
      count;
    for (;;) {
      offset = Number(before & 0xffffffffn);
      count = Number(before >> 32n);
      const nextOffset = offset + length,
        nextCount = count + 1;
      // Reserve both ends in one CAS. A full arena is a cache miss, never a
      // wait: ownership/packing cannot consume anything until closure ends.
      if (nextOffset + nextCount * DESCRIPTOR_BYTES > capacity) return overflow();
      const after = (BigInt(nextCount) << 32n) | BigInt(nextOffset);
      const observed = Atomics.compareExchange(v.allocation, 0, before, after);
      if (observed === before) break;
      before = observed;
    }
    const descriptor = capacity - (count + 1) * DESCRIPTOR_BYTES;
    v.bytes.set(Buffer.from(hash, "hex"), descriptor);
    v.words[(descriptor + 32) / 4] = offset;
    v.bytes.set(payload, offset);
    // Complete the descriptor last. Readers are still forbidden until join.
    Atomics.store(v.words, (descriptor + 36) / 4, length);
    return true;
  };
}

/** Coordinator owner. The caller keeps its full byte lease until dispose(),
 * including after individual records have been consumed from this arena. */
export class NavigationSourceCapture {
  constructor(capacity) {
    if (
      !Number.isSafeInteger(capacity) ||
      capacity < HEADER_BYTES + DESCRIPTOR_BYTES ||
      capacity >= 2 ** 31 ||
      capacity % 8
    )
      throw Error("invalid navigation capture capacity");
    this.capacity = capacity;
    this.v = views(new SharedArrayBuffer(capacity));
    Atomics.store(this.v.allocation, 0, BigInt(HEADER_BYTES));
    this.index = null;
    this.count = 0;
    this.descriptorStart = 0;
    this.hits = 0;
    this.hitBytes = 0;
    this.fallbacks = 0;
    this.finalMetrics = null;
  }
  get buffer() {
    return this.v?.buffer;
  }
  metrics() {
    if (this.finalMetrics) return this.finalMetrics;
    const allocation = Atomics.load(this.v.allocation, 0),
      count = Number(allocation >> 32n);
    return {
      arenaBytes: this.capacity,
      capturedObjects: count,
      capturedBytes: Number(allocation & 0xffffffffn) - HEADER_BYTES,
      metadataBytes: HEADER_BYTES + count * DESCRIPTOR_BYTES,
      overflowObjects: Number(Atomics.load(this.v.overflow, 0)),
      overflowBytes: Number(Atomics.load(this.v.overflow, 1)),
      hits: this.hits,
      hitBytes: this.hitBytes,
      fallbacks: this.fallbacks,
    };
  }
  seal() {
    if (!this.v || Atomics.load(this.v.state, 0) === CLOSED) throw Error("navigation capture is closed");
    if (Atomics.load(this.v.state, 0) === SEALED) return;
    // The pool must already have joined every writer. No successful API read
    // can establish this condition on its own; it is a lifecycle obligation.
    const allocation = Atomics.load(this.v.allocation, 0),
      end = Number(allocation & 0xffffffffn);
    const count = Number(allocation >> 32n),
      start = this.capacity - count * DESCRIPTOR_BYTES;
    if (end > start) throw Error("overlapping navigation capture regions");
    for (let at = 0; at < count; at++) {
      const from = start + at * DESCRIPTOR_BYTES,
        to = start + at * COMPACT_DESCRIPTOR_BYTES;
      const length = Atomics.load(this.v.words, (from + 36) / 4);
      const offset = this.v.words[(from + 32) / 4];
      if (!length || length >= USED || offset < HEADER_BYTES || offset + length > end)
        throw Error("incomplete navigation capture descriptor");
      // Forward compaction only overwrites already-read source descriptors.
      this.v.bytes.copyWithin(to, from, from + COMPACT_DESCRIPTOR_BYTES);
    }
    let index = new Uint32Array(this.v.buffer, start + count * COMPACT_DESCRIPTOR_BYTES, count);
    let scratch = new Uint32Array(this.v.buffer, start + count * (COMPACT_DESCRIPTOR_BYTES + 4), count);
    const counters = new Uint32Array(this.v.buffer, 64, 256);
    for (let at = 0; at < count; at++) index[at] = at;
    // Sort exact byte hashes with bounded scratch, without a JS object index
    // or a guessed hash-table capacity. Descriptors remain compact/contiguous.
    for (let byte = 31; byte >= 0; byte--) {
      counters.fill(0);
      for (let at = 0; at < count; at++)
        counters[this.v.bytes[start + index[at] * COMPACT_DESCRIPTOR_BYTES + byte]]++;
      let cursor = 0;
      for (let value = 0; value < 256; value++) {
        const size = counters[value];
        counters[value] = cursor;
        cursor += size;
      }
      for (let at = 0; at < count; at++) {
        const id = index[at],
          value = this.v.bytes[start + id * COMPACT_DESCRIPTOR_BYTES + byte];
        scratch[counters[value]++] = id;
      }
      [index, scratch] = [scratch, index];
    }
    this.count = count;
    this.descriptorStart = start;
    this.index = index;
    Atomics.store(this.v.state, 0, SEALED);
  }
  take(hash) {
    if (!this.v || Atomics.load(this.v.state, 0) !== SEALED)
      throw Error("navigation capture is not readable");
    if (!hashPattern.test(hash)) throw Error("invalid navigation content address");
    const key = Buffer.from(hash, "hex");
    let low = 0,
      high = this.count;
    while (low < high) {
      const middle = Math.floor((low + high) / 2),
        descriptor = this.descriptorStart + this.index[middle] * COMPACT_DESCRIPTOR_BYTES;
      let comparison = 0;
      for (let byte = 0; byte < 32; byte++) {
        comparison = this.v.bytes[descriptor + byte] - key[byte];
        if (comparison) break;
      }
      if (comparison < 0) low = middle + 1;
      else if (comparison > 0) high = middle;
      else {
        const word = (descriptor + 36) / 4,
          length = Atomics.load(this.v.words, word);
        if (length & USED) return null;
        if (Atomics.compareExchange(this.v.words, word, length, length | USED) !== length) return null;
        const offset = this.v.words[(descriptor + 32) / 4];
        this.hits++;
        this.hitBytes += length;
        return Buffer.from(this.v.buffer, offset, length);
      }
    }
    return null;
  }
  source(source) {
    if (!this.v || Atomics.load(this.v.state, 0) !== SEALED)
      throw Error("navigation capture is not readable");
    const authenticated = typeof source.getAuthenticated === "function";
    const read = (authenticated ? source.getAuthenticated : source.get).bind(source);
    const get = async (hash) => {
      const captured = this.take(hash);
      if (captured) return captured;
      this.fallbacks++;
      return read(hash);
    };
    // A custom get-only source retains the explicit digest in the record
    // producer. Never turn that fallback into a false authenticated contract.
    return authenticated
      ? {
          getAuthenticated: get,
          capture: {
            buffer: this.v.buffer,
            count: this.count,
            descriptorStart: this.descriptorStart,
            indexOffset: this.index.byteOffset,
          },
          recordCaptureWork: ({ hits = 0, hitBytes = 0 }) => {
            this.hits += hits;
            this.hitBytes += hitBytes;
          },
        }
      : { get };
  }
  dispose() {
    if (!this.v) return;
    this.finalMetrics = this.metrics();
    Atomics.store(this.v.state, 0, CLOSED);
    this.index = null;
    this.v = null;
  }
}

/** A sealed arena belongs to the parent until every reader isolate exits.
 * Each descriptor can be claimed once; misses use the parent's original
 * authenticated reader rather than a new filesystem authority in the worker. */
export function createNavigationCaptureReader({ buffer, count, descriptorStart, indexOffset }) {
  const v = views(buffer),
    index = new Uint32Array(buffer, indexOffset, count);
  return (hash) => {
    if (Atomics.load(v.state, 0) !== SEALED || !hashPattern.test(hash))
      throw Error("navigation capture is not readable");
    const key = Buffer.from(hash, "hex");
    let low = 0,
      high = count;
    while (low < high) {
      const middle = (low + high) >>> 1,
        descriptor = descriptorStart + index[middle] * COMPACT_DESCRIPTOR_BYTES;
      let comparison = 0;
      for (let byte = 0; byte < 32; byte++) {
        comparison = v.bytes[descriptor + byte] - key[byte];
        if (comparison) break;
      }
      if (comparison < 0) low = middle + 1;
      else if (comparison > 0) high = middle;
      else {
        const word = (descriptor + 36) / 4,
          length = Atomics.load(v.words, word);
        if (length & USED || Atomics.compareExchange(v.words, word, length, length | USED) !== length)
          return null;
        return Buffer.from(buffer, v.words[(descriptor + 32) / 4], length);
      }
    }
    return null;
  };
}
