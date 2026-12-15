import { IndexTreeOperation } from "../../../src/shared/search/index-tree.mjs";
import { nativeIndexCodec } from "../../index/index-codec.mjs";

const common = (a, b) => {
  let end = 0;
  while (end < a.length && a[end] === b[end]) end++;
  return a.slice(0, end);
};

/** Cold, sorted production of the existing canonical radix format. A completed
 * subtree cannot receive a later sorted key, so publish it once and retain only
 * descriptors and the active prefix frontier. Mutation still uses IndexTree.
 * The inherited codec/persistence owns wire bytes, value boundaries and limits. */
export class SortedIndexTreeWriter extends IndexTreeOperation {
  constructor(store, limits, { signal, codec = nativeIndexCodec } = {}) {
    super(store, limits, codec);
    this.signal = signal;
    this.begin(null);
  }

  async publish(node) {
    this.signal?.throwIfAborted();
    const descriptor = await this.save(node, []);
    // A cold producer never reloads completed subtrees. These operation caches
    // and mutation receipts must not become another complete directory table.
    this.nodes.clear();
    this.summaries.clear();
    this.added.clear();
    this.values.clear();
    this.encoded.clear();
    return descriptor;
  }

  async finishFrame(frame) {
    await Promise.resolve();
    this.signal?.throwIfAborted();
    if (frame.kind === "leaf") {
      const rows = [];
      for (const row of frame.rows) rows.push(await this.persist(row));
      return this.publish({ kind: "leaf", rows });
    }
    frame.children.push(await this.finishFrame(frame.active));
    return this.publish({ kind: "branch", prefix: frame.prefix, children: frame.children });
  }

  leaf(row) {
    return { kind: "leaf", first: row.key, rows: [row], bytes: this.rowUnits(row) };
  }

  async append(frame, row) {
    await Promise.resolve();
    this.signal?.throwIfAborted();
    if (!frame) return this.leaf(row);
    if (frame.kind === "leaf") {
      frame.rows.push(row);
      frame.bytes += this.rowUnits(row);
      if (this.fits(frame.rows.length, frame.bytes)) return frame;
      const rows = frame.rows;
      frame = {
        kind: "branch",
        first: frame.first,
        prefix: common(this.codec.encodeKey(frame.first), this.codec.encodeKey(row.key)),
        children: [],
        active: null,
      };
      for (const item of rows) frame = await this.append(frame, item);
      return frame;
    }
    const encoded = this.codec.encodeKey(row.key);
    if (!encoded.startsWith(frame.prefix)) {
      const prefix = common(this.codec.encodeKey(frame.first), encoded),
        closed = await this.finishFrame(frame);
      return {
        kind: "branch",
        first: frame.first,
        prefix,
        children: [closed],
        digit: encoded[prefix.length],
        active: this.leaf(row),
      };
    }
    const digit = encoded[frame.prefix.length];
    if (frame.active && frame.digit !== digit) {
      frame.children.push(await this.finishFrame(frame.active));
      frame.active = null;
    }
    frame.digit = digit;
    frame.active = await this.append(frame.active, row);
    return frame;
  }

  async write(entries) {
    let frame = null,
      previous;
    for await (const [key, value] of entries) {
      this.signal?.throwIfAborted();
      if (typeof key !== "string" || (previous !== undefined && key <= previous))
        throw Error("Cold index entries must be unique and sorted");
      const raw = this.codec.canonical(value);
      if (raw === undefined) throw Error("index value must be JSON serializable");
      const size = this.codec.byteLength(raw);
      this.stats.valuesSerialized++;
      frame = await this.append(frame, {
        key,
        raw,
        size,
        value: size <= this.inlineBytes ? "~" + raw : this.codec.digest(raw),
      });
      previous = key;
    }
    const result = frame ? await this.finishFrame(frame) : null;
    return { root: result ? { layout: this.layout, ...result } : null, counters: { ...this.stats } };
  }
}
