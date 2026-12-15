import { gunzipSync } from "node:zlib";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import {
  logicalRangeRows,
  logicalRangeByExtent,
  readInlineLogicalRange,
  checkLogicalRangePage,
} from "../../../src/shared/logical/logical-range.mjs";
import { digest } from "../../storage/content-identity.mjs";

/** The native rasterizer asks the same immutable geometry for its current
 * strip. It never hydrates the selected profile into a whole-document row
 * array, ID map, Fenwick tree or spatial tree. */
export class LogicalMinimapSource {
  #pages = new Map();
  #bytes = 0;
  constructor(profile, store, signal) {
    this.profile = profile;
    this.store = store;
    this.signal = signal;
  }
  read = async (ref) => {
    this.signal?.throwIfAborted();
    if (ref.inline) return readInlineLogicalRange(ref, digest);
    let entry = this.#pages.get(ref.digest);
    if (!entry) {
      const bytes = await this.store.get(ref.digest);
      if (!bytes) throw Error("Native logical source page is missing");
      const raw = gunzipSync(unwrapPayload(bytes));
      entry = { page: JSON.parse(raw), bytes: raw.length * 2 };
      if (entry.bytes <= 2 * 1024 ** 2) {
        this.#pages.set(ref.digest, entry);
        this.#bytes += entry.bytes;
        while (this.#bytes > 2 * 1024 ** 2) {
          const [key, old] = this.#pages.entries().next().value;
          this.#pages.delete(key);
          this.#bytes -= old.bytes;
        }
      }
    } else {
      this.#pages.delete(ref.digest);
      this.#pages.set(ref.digest, entry);
    }
    return checkLogicalRangePage(entry.page, ref);
  };
  async record(root, ordinal) {
    for await (const row of logicalRangeRows(root, this.read, {
      from: ordinal,
      to: ordinal + 1,
      signal: this.signal,
    }))
      return row;
    throw Error("Native logical source record is missing");
  }
  async prefix(ordinal) {
    const root = this.profile.geometry;
    return ordinal === root.count ? root.extent : (await this.record(root, ordinal)).start;
  }
  async row(group) {
    const { value, start } = await this.record(this.profile.rowDirectory, group);
    if (!value.digest || !value.height) return null;
    return {
      ...value,
      id: "logical-map-" + (value.key ?? group),
      index: group,
      top:
        this.profile.regionEncoding === "native-ranges/1"
          ? start
          : await this.prefix(group * this.profile.groupRows),
      visible: true,
      paint: keyOf(this.profile.paintAlgorithm, value.paint ?? value.digest),
      atlasInstance: keyOf(value.key ?? group, value.digest),
    };
  }
  async range(from, to) {
    const result = [];
    if (this.profile.regionEncoding === "native-ranges/1") {
      for await (const { value, ordinal, start } of logicalRangeByExtent(
        this.profile.rowDirectory,
        this.read,
        from,
        to,
        this.signal,
      )) {
        if (!value.digest || !value.height) continue;
        result.push({
          ...value,
          id: "logical-map-" + value.key,
          index: ordinal,
          top: start,
          visible: true,
          paint: keyOf(this.profile.paintAlgorithm, value.paint ?? value.digest),
          atlasInstance: keyOf(value.key, value.digest),
        });
      }
      return result;
    }
    let previous = -1;
    for await (const row of logicalRangeByExtent(this.profile.geometry, this.read, from, to, this.signal)) {
      const group = Math.floor(row.ordinal / this.profile.groupRows);
      if (group === previous) continue;
      previous = group;
      const value = await this.row(group);
      if (value) result.push(value);
    }
    return result;
  }
  async *partitions(divisor) {
    const target = 1024 * divisor,
      minimum = 256 * divisor,
      total = this.profile.geometry.extent;
    let from = 0;
    const pieces = function* (to) {
      while (from < to) {
        const end = Math.min(to, from + target);
        yield { from, to: end };
        from = end;
      }
    };
    for (let group = 0; group < this.profile.rowDirectory.count; group++) {
      this.signal?.throwIfAborted();
      const row = await this.row(group);
      if (row && row.top > from && (row.top - from >= minimum || row.height >= target))
        yield* pieces(row.top);
    }
    yield* pieces(total);
  }
}

/** The same authenticated range reader also supplies native sidebar strips.
 * Row advances include their real margins; only a requested strip is placed. */
export class NativeMinimapRowSource extends LogicalMinimapSource {
  async range(from, to) {
    const result = [];
    for await (const { value, ordinal, start } of logicalRangeByExtent(
      this.profile.rowDirectory,
      this.read,
      from,
      to,
      this.signal,
    ))
      if (value.height)
        result.push({
          ...value,
          index: ordinal,
          top: start + (value.gap ?? 0) / 2,
          visible: true,
          atlasInstance: keyOf(ordinal, value.digest),
        });
    return result;
  }
  async *partitions(divisor) {
    const target = 1024 * divisor,
      minimum = 256 * divisor;
    let from = 0;
    const pieces = function* (to) {
      while (from < to) {
        const end = Math.min(to, from + target);
        yield { from, to: end };
        from = end;
      }
    };
    for await (const { value, start } of logicalRangeRows(this.profile.rowDirectory, this.read, {
      signal: this.signal,
    })) {
      const top = start + (value.gap ?? 0) / 2;
      if (top > from && (top - from >= minimum || value.height >= target)) yield* pieces(top);
    }
    yield* pieces(this.profile.rowDirectory.extent);
  }
}
