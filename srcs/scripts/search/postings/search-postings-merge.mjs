import { PostingTable } from "./search-postings-table.mjs";
import {
  createPostingSlots,
  encodedTextBuffer,
  lookupPostingSlot,
  postingKey,
} from "./search-postings-worker.mjs";

/** Allocate exactly once for all posting IDs. Per-key views share the buffer;
 * no boxed-number arrays, geometric array growth or repeated concatenations. */
function allocate(counts, table) {
  let total = 0;
  for (const count of counts.values()) total += count;
  if (!Number.isSafeInteger(total) || total < 0) throw Error("invalid merged posting capacity");
  const storage = new Int32Array(total);
  if (table) {
    const keys = [...counts.keys()],
      offsets = new Float64Array(keys.length),
      sizes = [...counts.values()],
      ordinals = new Map();
    let offset = 0;
    for (let i = 0; i < keys.length; i++) {
      offsets[i] = offset;
      offset += sizes[i];
      ordinals.set(keys[i], i);
    }
    return new PostingTable(ordinals, keys, sizes, offsets, storage);
  }
  const postings = new Map();
  let offset = 0;
  for (const [key, count] of counts) {
    postings.set(key, storage.subarray(offset, offset + count));
    offset += count;
  }
  return postings;
}

// Consume each encoded key in the counting pass. A document can carry over
// 700,000 keys, most already seen in earlier documents. Keep only ordinals
// until a key first acquires an owned record in the collection.
function postingKeyReader(blob, lengths, encoding) {
  const bytes = encodedTextBuffer(blob, lengths, encoding);
  let offset = 0;
  return {
    next(length) {
      const start = offset;
      offset += length * 2;
      if (offset > bytes.length) throw Error("truncated posting text transport");
      // The wire prefix "g:" is two UTF-16LE code units. Preserve NULs and
      // unpaired surrogates exactly as in the document encoder.
      if (length >= 3 && length <= 5 && bytes.readUInt32LE(start) === 0x003a0067) {
        let gram = 1;
        for (let at = start + 4; at < offset; at += 2) gram = gram * 65536 + bytes.readUInt16LE(at);
        return gram;
      }
      return bytes.toString("utf16le", start, offset);
    },
    finish() {
      if (offset !== bytes.length) throw Error("trailing posting text bytes");
    },
  };
}

export function compactPostings(postings, { table = false } = {}) {
  const result = allocate(new Map([...postings].map(([key, ids]) => [key, ids.length])), table);
  for (const [key, ids] of postings) result.get(key).set(ids);
  return result;
}

/** Input shards are consecutive record ranges. Appending in shard order is
 * already a sorted merge; IDs never need a second sort. */
export function mergePostingPartials(partials, vocabulary, { table = false } = {}) {
  const slotFor = createPostingSlots(),
    keysInOrder = [],
    countsByOrdinal = [],
    decoded = [];
  for (const partial of partials) {
    const { keyBlob, keyLengths, keyEncoding, counts, ids, vocabulary: words } = partial;
    const keys = postingKeyReader(keyBlob, keyLengths, keyEncoding);
    if (keyLengths.length !== counts.length) throw Error("posting key/count length mismatch");
    const ordinals = new Uint32Array(counts.length);
    let total = 0;
    for (let k = 0; k < counts.length; k++) {
      const count = counts[k];
      if (!Number.isSafeInteger(count) || count <= 0 || total + count > ids.length)
        throw Error("invalid posting count");
      total += count;
      const key = keys.next(keyLengths[k]);
      const ordinal = slotFor(key, keysInOrder.length);
      if (ordinal === keysInOrder.length) {
        keysInOrder.push(postingKey(key));
        countsByOrdinal.push(count);
      } else countsByOrdinal[ordinal] += count;
      ordinals[k] = ordinal;
    }
    keys.finish();
    if (total !== ids.length) throw Error("trailing posting record ids");
    for (const word of words) vocabulary.add(word);
    decoded.push({ ordinals, counts, ids });
  }
  let capacity = 0;
  const offsets = new Float64Array(keysInOrder.length),
    positions = new Float64Array(keysInOrder.length);
  for (let i = 0; i < keysInOrder.length; i++) {
    offsets[i] = positions[i] = capacity;
    capacity += countsByOrdinal[i];
  }
  if (!Number.isSafeInteger(capacity) || capacity < 0) throw Error("invalid merged posting capacity");
  const storage = new Int32Array(capacity);
  for (const { ordinals, counts, ids } of decoded) {
    let at = 0;
    for (let k = 0; k < counts.length; k++) {
      const ordinal = ordinals[k],
        start = positions[ordinal];
      if (ids[at] < 0 || (start > offsets[ordinal] && storage[start - 1] >= ids[at]))
        throw Error("posting shards are not consecutive ordered ranges");
      // Avoid allocating a subarray for each short posting list.
      if (counts[k] <= 8) {
        for (let j = 0; j < counts[k]; j++) storage[start + j] = ids[at + j];
      } else storage.set(ids.subarray(at, at + counts[k]), start);
      positions[ordinal] = start + counts[k];
      at += counts[k];
    }
  }
  for (let i = 0; i < keysInOrder.length; i++)
    if (positions[i] !== offsets[i] + countsByOrdinal[i]) throw Error("incomplete posting merge");
  if (table)
    return new PostingTable(
      { get: (key) => lookupPostingSlot(slotFor, key) },
      keysInOrder,
      countsByOrdinal,
      offsets,
      storage,
    );
  const postings = new Map();
  for (let i = 0; i < keysInOrder.length; i++)
    postings.set(keysInOrder[i], storage.subarray(offsets[i], positions[i]));
  return postings;
}

/** Document-local IDs precede the collection's global stable visibility sort.
 * Mapping entries are final IDs only for the first directory-order text owner;
 * -1 suppresses duplicate text owners. Within each visibility range, document
 * order and local first-occurrence order already imply increasing global IDs. */
export async function mergeDocumentPostingPartials(
  partials,
  mappings,
  boundary,
  vocabulary,
  { table = false, signal, onYield } = {},
) {
  if (partials.length !== mappings.length) throw Error("missing document posting mapping");
  signal?.throwIfAborted();
  let remainingKeys = 16384,
    remainingIds = 524288,
    yields = 0;
  const pause = async (phase) => {
    signal?.throwIfAborted();
    onYield?.({ phase, yields: ++yields, at: performance.now() });
    await new Promise((resolve) => setImmediate(resolve));
    signal?.throwIfAborted();
    remainingKeys = 16384;
    remainingIds = 524288;
  };
  const slotFor = createPostingSlots(),
    keysInOrder = [],
    countsByOrdinal = [],
    visibleCounts = [],
    decoded = [];
  for (let p = 0; p < partials.length; p++) {
    const partial = partials[p],
      mapping = mappings[p];
    const keys = postingKeyReader(partial.keyBlob, partial.keyLengths, partial.keyEncoding);
    if (partial.keyLengths.length !== partial.counts.length) throw Error("posting key/count length mismatch");
    const ordinals = new Uint32Array(partial.counts.length).fill(0xffffffff);
    let at = 0;
    for (let k = 0; k < ordinals.length; k++) {
      const key = keys.next(partial.keyLengths[k]);
      const count = partial.counts[k];
      if (!Number.isSafeInteger(count) || count <= 0 || at + count > partial.ids.length)
        throw Error("invalid document posting count");
      let owned = 0,
        shown = 0,
        previous = -1;
      for (let i = at; i < at + count; i++) {
        const local = partial.ids[i];
        if (local <= previous || local >= mapping.length) throw Error("invalid document posting IDs");
        previous = local;
        const id = mapping[local];
        if (id >= 0) {
          owned++;
          if (id < boundary) shown++;
        }
        if (--remainingIds === 0) await pause("count-ids");
      }
      if (owned) {
        const ordinal = slotFor(key, keysInOrder.length);
        if (ordinal === keysInOrder.length) {
          keysInOrder.push(postingKey(key));
          countsByOrdinal.push(0);
          visibleCounts.push(0);
        }
        ordinals[k] = ordinal;
        countsByOrdinal[ordinal] += owned;
        visibleCounts[ordinal] += shown;
      }
      at += count;
      if (--remainingKeys === 0) await pause("count-keys");
    }
    keys.finish();
    if (at !== partial.ids.length) throw Error("trailing document posting IDs");
    for (const word of partial.vocabulary) {
      vocabulary.add(word);
      if (--remainingKeys === 0) await pause("vocabulary");
    }
    decoded.push({ partial, mapping, ordinals });
  }
  const offsets = new Float64Array(keysInOrder.length),
    shownPositions = new Float64Array(keysInOrder.length),
    foldedPositions = new Float64Array(keysInOrder.length);
  let capacity = 0;
  for (let i = 0; i < keysInOrder.length; i++) {
    offsets[i] = shownPositions[i] = capacity;
    foldedPositions[i] = capacity + visibleCounts[i];
    capacity += countsByOrdinal[i];
    if (--remainingKeys === 0) await pause("allocate");
  }
  if (!Number.isSafeInteger(capacity) || capacity < 0) throw Error("invalid merged posting capacity");
  const storage = new Int32Array(capacity);
  // Two disjoint cursors preserve the same visible-then-folded sorted rows
  // while visiting each owned ID once. Directory/local order sorts each range.
  for (const { partial, mapping, ordinals } of decoded) {
    let at = 0;
    for (let k = 0; k < ordinals.length; k++) {
      const ordinal = ordinals[k],
        end = at + partial.counts[k];
      if (ordinal !== 0xffffffff) {
        let shown = shownPositions[ordinal],
          folded = foldedPositions[ordinal];
        const start = offsets[ordinal],
          foldStart = start + visibleCounts[ordinal];
        for (let i = at; i < end; i++) {
          const id = mapping[partial.ids[i]];
          if (id >= 0) {
            if (id < boundary) {
              if (shown > start && storage[shown - 1] >= id)
                throw Error("document posting merge is not increasing");
              storage[shown++] = id;
            } else {
              if (folded > foldStart && storage[folded - 1] >= id)
                throw Error("document posting merge is not increasing");
              storage[folded++] = id;
            }
          }
          if (--remainingIds === 0) await pause("fill-ids");
        }
        shownPositions[ordinal] = shown;
        foldedPositions[ordinal] = folded;
      }
      at = end;
      if (--remainingKeys === 0) await pause("fill-keys");
    }
  }
  for (let i = 0; i < keysInOrder.length; i++) {
    if (
      shownPositions[i] !== offsets[i] + visibleCounts[i] ||
      foldedPositions[i] !== offsets[i] + countsByOrdinal[i]
    )
      throw Error("incomplete document posting merge");
    if (--remainingKeys === 0) await pause("verify");
  }
  if (table)
    return new PostingTable(
      { get: (key) => lookupPostingSlot(slotFor, key) },
      keysInOrder,
      countsByOrdinal,
      offsets,
      storage,
      { boundary, counts: visibleCounts },
    );
  const postings = new Map();
  for (let i = 0; i < keysInOrder.length; i++) {
    postings.set(keysInOrder[i], storage.subarray(offsets[i], offsets[i] + countsByOrdinal[i]));
    if (--remainingKeys === 0) await pause("legacy-map");
  }
  return postings;
}
