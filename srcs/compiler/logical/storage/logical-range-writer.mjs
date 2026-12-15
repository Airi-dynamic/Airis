import { canonical } from "../../../src/shared/canonical.mjs";
import { gzipSync } from "node:zlib";
import { digest } from "../../storage/content-identity.mjs";
import { wrapPayload } from "../../../scripts/page/payload-script.mjs";
import { logicalRangeRefValid, LOGICAL_INLINE_BYTES } from "../../../src/shared/logical/logical-range.mjs";

/** Ordered, authenticated pages. The frontier owns at most one page per level;
 * neither record count nor text length requires a resident directory. Extent
 * is a component-defined additive measure, independent of physical packaging.
 * Callers put variable-sized fields in text trees before appending records. */
export class LogicalRangeWriter {
  #levels = [];
  #closed = false;
  constructor(
    emit,
    { pageBytes = 32 * 1024, fanout = 32, inlineBytes = 0, beforePublish, onReference } = {},
  ) {
    this.emit = emit;
    this.beforePublish = beforePublish;
    this.onReference = onReference;
    this.pageBytes = pageBytes;
    this.fanout = fanout;
    this.inlineBytes = Math.min(LOGICAL_INLINE_BYTES, Math.max(0, inlineBytes));
    this.bytes = 0;
    this.pages = 0;
  }
  #publish(page) {
    this.beforePublish?.(page);
    const value = { version: 1, kind: "logical-range", ...page },
      raw = JSON.stringify(value);
    if (this.inlineBytes && Buffer.byteLength(raw) <= this.inlineBytes) {
      const wire = canonical(value),
        hash = digest(wire);
      this.pages++;
      return {
        file: "logical-inline:" + hash,
        digest: hash,
        count: page.count,
        extent: page.extent,
        inline: JSON.parse(wire),
      };
    }
    const bytes = wrapPayload(gzipSync(Buffer.from(raw), { level: 6, mtime: 0 }));
    const hash = digest(bytes),
      file = this.emit(bytes, hash);
    this.bytes += bytes.length;
    this.pages++;
    const ref = { file, digest: hash, count: page.count, extent: page.extent };
    this.onReference?.(ref);
    return ref;
  }
  #push(level, row) {
    let pending = (this.#levels[level] ??= { rows: [], bytes: 0, count: 0, extent: 0 });
    const bytes = Buffer.byteLength(JSON.stringify(row));
    if (
      pending.rows.length &&
      (pending.rows.length >= this.fanout || pending.bytes + bytes > this.pageBytes)
    ) {
      this.#flush(level);
      pending = this.#levels[level];
    }
    // Flushing a level can populate higher levels, never replace this frontier.
    pending.rows.push(row);
    pending.bytes += bytes;
    pending.count += level ? row.count : 1;
    pending.extent += row.extent;
  }
  #flush(level) {
    const pending = this.#levels[level];
    if (!pending?.rows.length) return;
    const ref = this.#publish({
      count: pending.count,
      extent: pending.extent,
      [level ? "children" : "rows"]: pending.rows,
    });
    this.#levels[level] = { rows: [], bytes: 0, count: 0, extent: 0 };
    this.#push(level + 1, ref);
  }
  append(value, extent = 1) {
    if (this.#closed) throw Error("logical range writer already closed");
    if (!Number.isFinite(extent) || extent < 0) throw Error("invalid logical extent");
    this.#push(0, { value, extent });
  }
  /** Compose an already closed logical subtree without flattening its rows.
   * A fold owns one source range; its default mask adds one authenticated page.
   * Mixed subtree sizes retain order and the same count/extent contract. */
  appendRange(reference, mask) {
    if (this.#closed) throw Error("logical range writer already closed");
    if (!logicalRangeRefValid(reference) || (mask !== undefined && (typeof mask !== "string" || !mask)))
      throw Error("invalid logical subtree reference");
    if (!reference.count) return;
    if (this.#levels[0]?.rows.length) this.#flush(0);
    this.#push(
      1,
      mask === undefined
        ? reference
        : this.#publish({
            count: reference.count,
            extent: 0,
            source: reference,
            mask,
          }),
    );
  }
  finish() {
    if (this.#closed) throw Error("logical range writer already closed");
    this.#closed = true;
    for (let level = 0; level < this.#levels.length; level++) {
      const pending = this.#levels[level];
      if (!pending?.rows.length) continue;
      const hasHigher = this.#levels.slice(level + 1).some((entry) => entry?.rows.length);
      if (level && pending.rows.length === 1 && !hasHigher) return pending.rows[0];
      if (!hasHigher)
        return this.#publish({
          count: pending.count,
          extent: pending.extent,
          [level ? "children" : "rows"]: pending.rows,
        });
      this.#flush(level);
    }
    return this.#publish({ count: 0, extent: 0, rows: [] });
  }
}

/** UTF-16 logical coordinates match browser Range and source locations. A
 * chunk boundary never tears a scalar value; consumers can read any subrange. */
export function writeLogicalText(text, emit, options) {
  const writer = new LogicalRangeWriter(emit, options);
  for (const chunk of logicalTextChunks(text)) writer.append(chunk, chunk.length);
  return writer.finish();
}

export function* logicalTextChunks(text) {
  for (let from = 0; from < text.length;) {
    let to = Math.min(text.length, from + 8192);
    if (to < text.length && /[\uD800-\uDBFF]/u.test(text[to - 1])) to--;
    yield text.slice(from, to);
    from = to;
  }
}
