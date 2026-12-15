// "g:" sorts before "w:". A gram has at most three UTF-16 code units.
// Stable passes from the last unit to the first give the default JS string
// order, including prefixes (bucket 0), embedded NULs (1), and surrogates.
function sortedOrdinals(keys, ordinalByKey) {
  const defaultOrder = () => Uint32Array.from([...keys].sort(), (key) => ordinalByKey.get(key));
  if (keys.length < 65536) return defaultOrder();
  let order = new Uint32Array(keys.length),
    grams = 0;
  const words = [];
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (key.startsWith("g:") && key.length <= 5) order[grams++] = i;
    else if (key.startsWith("w:")) words.push(key);
    else return defaultOrder();
  }
  let scratch = new Uint32Array(order.length);
  const positions = new Uint32Array(65537);
  for (let column = 4; column >= 2; column--) {
    positions.fill(0);
    for (let i = 0; i < grams; i++) {
      const key = keys[order[i]];
      positions[column < key.length ? key.charCodeAt(column) + 1 : 0]++;
    }
    let start = 0;
    for (let bucket = 0; bucket < positions.length; bucket++) {
      const size = positions[bucket];
      positions[bucket] = start;
      start += size;
    }
    for (let i = 0; i < grams; i++) {
      const ordinal = order[i],
        key = keys[ordinal];
      const bucket = column < key.length ? key.charCodeAt(column) + 1 : 0;
      scratch[positions[bucket]++] = ordinal;
    }
    [order, scratch] = [scratch, order];
  }
  for (const key of words.sort()) order[grams++] = ordinalByKey.get(key);
  return order;
}

/** Immutable-by-convention index working set. One backing buffer and numeric
 * metadata replace one retained typed-array view and tuple per vocabulary key. */
export class PostingTable {
  constructor(ordinalByKey, keysInOrder, counts, offsets, storage, visibility) {
    Object.assign(this, { ordinalByKey, keysInOrder, counts, offsets, storage, visibility });
  }
  get size() {
    return this.keysInOrder.length;
  }
  keys() {
    return this.keysInOrder.values();
  }
  get(key) {
    const ordinal = this.ordinalByKey.get(key);
    return ordinal === undefined ? undefined : this.idsAt(ordinal);
  }
  idsAt(ordinal) {
    const start = this.offsets[ordinal];
    return this.storage.subarray(start, start + this.counts[ordinal]);
  }
  visiblePrefix(ordinal, boundary) {
    if (this.visibility && this.visibility.boundary === boundary) return this.visibility.counts[ordinal];
    const start = this.offsets[ordinal];
    let low = 0,
      high = this.counts[ordinal];
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.storage[start + mid] < boundary) low = mid + 1;
      else high = mid;
    }
    return low;
  }
  orderedRows(boundary) {
    const { keysInOrder, counts, offsets, storage } = this;
    const order = sortedOrdinals(keysInOrder, this.ordinalByKey);
    const visible = new Uint32Array(order.length);
    for (let i = 0; i < order.length; i++) visible[i] = this.visiblePrefix(order[i], boundary);
    return {
      length: order.length,
      at(index) {
        const ordinal = order[index];
        return [
          keysInOrder[ordinal],
          storage.subarray(offsets[ordinal], offsets[ordinal] + counts[ordinal]),
          visible[index],
        ];
      },
      *costRows() {
        for (let i = 0; i < order.length; i++) {
          const ordinal = order[i];
          yield [keysInOrder[ordinal], counts[ordinal], visible[i]];
        }
      },
    };
  }
}
