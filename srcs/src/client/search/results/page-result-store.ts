import { createLogicalRangeBuilder } from "../../logical/logical-range-build";
import {
  LogicalRange,
  isLogicalRangeRef,
  type LogicalRangeRef,
  type LogicalRangePage,
} from "../../logical/logical-range";
import { MatchPageStore } from "./match-pages";
import { compactHitRanges, hitRangeAt, hitRangeCount } from "../engine/ranges";
import type { SearchHit, SearchResult, PageMatchRoot, Segment, SearchHitMetadata } from "../engine/types";
import { seedTextReference, readSeedText, type SeedTextLeaf } from "../index/seed-payload";
import { payloadDirectoryFromPage } from "../../resources/payload-directory";
type StoredHit = Omit<SearchHit, "segment"> & {
  segment?: Omit<Segment, "txt" | "a"> & Partial<Pick<Segment, "txt" | "a">>;
  seedText?: { leaf: SeedTextLeaf | number; slot: number };
  previews?: { offset: number; from: number; text: string; length: number }[];
};
export type PageMatchPreview = {
  hit: SearchHitMetadata;
  offsets: [number, number];
  excerpt?: { from: number; text: string; length: number };
};

type Location = { payload: LogicalRangeRef; slot: number };
type OwnerLocation = [digest: string, slot: number, count: number, extent: number];
const ownerPrefix = (owner: string) => JSON.stringify(owner) + ":";

/** Small queries keep their existing direct delivery. Larger queries write the
 * same logical count/extent pages used by source Find. The Worker keeps the
 * unfinished leaf and frontier decoded and passes immutable pages to readers. */
export class PageResultWriter {
  private store = new MatchPageStore();
  private inline: SearchHit[] = [];
  private inlineBytes = 0;
  private builder?: ReturnType<typeof createLogicalRangeBuilder<StoredHit>>;
  private owners: PageMatchRoot["owners"] = null;
  private written = 0;
  private ownerRows: [string, OwnerLocation][] = [];
  private ownerBytes = 0;
  private storedOccurrences = 0;
  private previewBytes = 0;
  total = 0;
  constructor(private signal: AbortSignal) {}
  private async flushOwners() {
    if (!this.ownerRows.length) return;
    this.owners = (await this.store.index(this.signal).apply(this.owners, this.ownerRows)).root;
    this.ownerRows = [];
    this.ownerBytes = 0;
  }
  private appendPage(hit: SearchHit) {
    const origin = hit.segment && seedTextReference(hit.segment);
    let stored: StoredHit = hit;
    if (origin) {
      const { txt: _text, a: _anchors, ...metadata } = hit.segment!;
      stored = { ...hit, segment: metadata, seedText: origin };
      // The matcher already owns these exact strings. Keep only the first
      // bounded occurrence window's real summaries in its existing result
      // payload, so presentation need not fetch those source leaves again.
      const previews: NonNullable<StoredHit["previews"]> = [],
        count = Math.min(hitRangeCount(hit), Math.max(0, 64 - this.storedOccurrences));
      for (let offset = 0; offset < count; offset++) {
        const [at, until] = hitRangeAt(hit, offset),
          from = Math.max(0, at - 80),
          end = Math.min(hit.segment!.txt.length, until + 180);
        if ((end - from) * 2 > 64 * 1024 - this.previewBytes) break;
        const preview = {
            offset,
            from,
            text: hit.segment!.txt.slice(from, end),
            length: hit.segment!.txt.length,
          },
          bytes = JSON.stringify(preview).length * 2 + 32;
        if (this.previewBytes + bytes > 64 * 1024) break;
        this.previewBytes += bytes;
        previews.push(preview);
      }
      if (previews.length) stored.previews = previews;
    }
    this.storedOccurrences += hitRangeCount(hit);
    return this.builder!.append({ value: stored, extent: hitRangeCount(hit) });
  }
  append(hit: SearchHit): Promise<void> | undefined {
    this.signal.throwIfAborted();
    this.total += hitRangeCount(hit);
    if (this.builder) return this.appendPage(hit);
    this.inline.push(hit);
    this.inlineBytes += JSON.stringify(hit).length * 3;
    if (this.inline.length <= 64 && this.inlineBytes <= 128 * 1024) return;
    this.builder = createLogicalRangeBuilder<StoredHit>(this.signal, {
      pageRows: 128,
      pageBytes: 256 * 1024,
      write: this.store.write,
      writeLeaf: async (page, signal) => {
        const sources = new Map<SeedTextLeaf, number>();
        const payload = await this.store.write(
          {
            ...page,
            rows: page.rows.map((row, slot) => {
              const source = row.value.seedText;
              if (!source || typeof source.leaf === "number") return row;
              const first = sources.get(source.leaf);
              if (first === undefined) {
                sources.set(source.leaf, slot);
                return row;
              }
              return { ...row, value: { ...row.value, seedText: { leaf: first, slot: source.slot } } };
            }),
          },
          signal,
        );
        for (let slot = 0; slot < page.rows.length; slot++) {
          const owner = page.rows[slot].value.segment?.o;
          if (owner) {
            const row: [string, OwnerLocation] = [
              ownerPrefix(owner) + String(this.written + slot).padStart(16, "0"),
              [payload.digest, slot, payload.count, payload.extent],
            ];
            const bytes = JSON.stringify(row).length * 3;
            if (this.ownerBytes + bytes > 256 * 1024) await this.flushOwners();
            this.ownerRows.push(row);
            this.ownerBytes += bytes;
          }
        }
        this.written += page.count;
        return this.store.write<Location>(
          { ...page, rows: page.rows.map((row, slot) => ({ extent: row.extent, value: { payload, slot } })) },
          signal,
        );
      },
    });
    const pending = this.inline;
    this.inline = [];
    return (async () => {
      for (const row of pending) {
        const flush = this.appendPage(row);
        if (flush) await flush;
      }
    })();
  }
  async finish(): Promise<Pick<SearchResult, "hits" | "total" | "pageMatches">> {
    this.signal.throwIfAborted();
    if (!this.builder)
      return {
        hits: this.inline.map((hit) => ({ ...hit, ...compactHitRanges(hit.ranges) })),
        total: this.total,
      };
    const root = await this.builder.snapshot();
    await this.flushOwners();
    return {
      hits: [],
      total: this.total,
      pageMatches: { version: 2, root, owners: this.owners, pages: this.store.pages },
    };
  }
}

/** The lightweight count/extent directory is separate from text and ranges, so
 * locating an occurrence reads only its index path and requested payload page. */
export class PageMatchReader {
  private store: MatchPageStore;
  private range: LogicalRange<Location>;
  private payloadRange: LogicalRange<StoredHit>;
  private directory = payloadDirectoryFromPage();
  private payload?: { ref: LogicalRangeRef; page: LogicalRangePage<StoredHit> };
  constructor(
    readonly descriptor: PageMatchRoot,
    base = document.baseURI,
  ) {
    if (descriptor.version !== 2) throw Error("搜索结果目录版本不受支持");
    this.store = new MatchPageStore(descriptor.pages);
    this.range = new LogicalRange<Location>(descriptor.root, base, undefined, null, this.store.read);
    this.payloadRange = new LogicalRange<StoredHit>(descriptor.root, base, undefined, null, this.store.read);
  }
  private async stored(location: Location, signal: AbortSignal) {
    signal.throwIfAborted();
    const ref = location?.payload;
    if (
      !isLogicalRangeRef(ref) ||
      !Number.isSafeInteger(location.slot) ||
      location.slot < 0 ||
      location.slot >= ref.count
    )
      throw Error("搜索载荷地址无效");
    const known = this.payload;
    if (
      !known ||
      ref.digest !== known.ref.digest ||
      ref.file !== known.ref.file ||
      ref.count !== known.ref.count ||
      ref.extent !== known.ref.extent
    ) {
      const page = await this.payloadRange.page(ref, signal);
      if (!page.rows) throw Error("搜索载荷页布局不受支持");
      this.payload = { ref, page };
    }
    const rows = this.payload!.page.rows!,
      row = rows[location.slot],
      stored = row.value;
    if (row.extent !== hitRangeCount(stored)) throw Error("搜索载荷与匹配计数不一致");
    return { stored, rows, count: row.extent };
  }
  private async resolve(location: Location, signal: AbortSignal): Promise<{ hit: SearchHit; count: number }> {
    const { stored, rows, count } = await this.stored(location, signal);
    if (!stored.seedText) return { hit: stored as SearchHit, count };
    let leaf = stored.seedText.leaf;
    if (typeof leaf === "number") {
      if (!Number.isSafeInteger(leaf) || leaf < 0 || leaf >= location.slot) throw Error("搜索原文页引用无效");
      const source = rows[leaf].value.seedText?.leaf;
      if (!source || typeof source === "number") throw Error("搜索原文页引用无效");
      leaf = source;
    }
    if (!stored.segment) throw Error("搜索原文缺少逻辑元数据");
    const text = await readSeedText(
      { leaf, slot: stored.seedText.slot },
      stored.id,
      stored.segment.o,
      signal,
      this.directory,
    );
    return { hit: { ...stored, segment: { ...stored.segment, ...text } }, count };
  }
  async readHit(address: Location, signal: AbortSignal) {
    return (await this.resolve(address, signal)).hit;
  }
  /** Visibility and grouping need identity, counts and owner metadata. They do
   * not hydrate authored text for every unloaded owner in a broad query. */
  async *metadataPages(signal: AbortSignal) {
    type MatchRow = { hit: SearchHitMetadata; start: number; count: number; address: Location };
    let page: MatchRow[] = [],
      digest = "";
    for await (const row of this.range.range(0, this.descriptor.root.count, signal)) {
      const { stored, count } = await this.stored(row.value, signal);
      if (row.extent !== count) throw Error("搜索结果与逻辑计数不一致");
      if (page.length && digest !== row.value.payload.digest) {
        yield page;
        page = [];
      }
      digest = row.value.payload.digest;
      page.push({
        hit: { id: stored.id, segment: stored.segment },
        start: row.start,
        count,
        address: row.value,
      });
    }
    if (page.length) yield page;
  }
  async at(index: number, signal: AbortSignal) {
    const row = await this.range.locate(index, signal);
    const { hit, count } = await this.resolve(row.value, signal);
    if (row.offset >= count) throw Error("搜索匹配偏移超出载荷");
    return { hit, offsets: hitRangeAt(hit, row.offset), ordinal: row.ordinal };
  }
  /** Rendering consumes a completed summary; navigation still resolves the
   * original full text and DOM locator through at(). */
  async previewAt(index: number, signal: AbortSignal): Promise<PageMatchPreview & { count: number }> {
    const row = await this.range.locate(index, signal),
      { stored, count } = await this.stored(row.value, signal);
    if (row.offset >= count) throw Error("搜索匹配偏移超出载荷");
    const excerpt = stored.previews?.find((preview) => preview.offset === row.offset);
    if (excerpt)
      return {
        hit: { id: stored.id, segment: stored.segment },
        offsets: hitRangeAt(stored, row.offset),
        excerpt,
        count,
      };
    const { hit } = await this.resolve(row.value, signal);
    return { hit, offsets: hitRangeAt(hit, row.offset), count };
  }
  async *rows(from: number, to: number, signal: AbortSignal) {
    for await (const row of this.range.range(from, to, signal)) {
      const { hit, count } = await this.resolve(row.value, signal);
      if (row.extent !== count) throw Error("搜索结果与逻辑计数不一致");
      yield { hit, ordinal: row.ordinal, start: row.start, count, payload: row.value.payload.digest };
    }
  }
  async *pages(signal: AbortSignal) {
    type MatchRow = { hit: SearchHit; start: number; count: number };
    let page: MatchRow[] = [],
      digest = "";
    for await (const row of this.rows(0, this.descriptor.root.count, signal)) {
      if (page.length && digest !== row.payload) {
        yield page;
        page = [];
      }
      digest = row.payload;
      page.push(row);
    }
    if (page.length) yield page;
  }
  async *forOwners(owners: Iterable<string>, signal: AbortSignal): AsyncGenerator<SearchHit> {
    const index = this.store.index(signal),
      input = owners[Symbol.iterator]();
    for (;;) {
      let pending: { owner: string; gte: string; lt: string; after?: string; limit: number }[] = [];
      while (pending.length < 32) {
        const next = input.next();
        if (next.done) break;
        const prefix = ownerPrefix(next.value);
        pending.push({ owner: next.value, gte: prefix, lt: prefix + "~", limit: 32 });
      }
      if (!pending.length) return;
      while (pending.length) {
        signal.throwIfAborted();
        const { pages } = await index.rangeMany(this.descriptor.owners, pending);
        const next = [];
        for (let at = 0; at < pages.length; at++) {
          const page = pages[at],
            request = pending[at];
          for (const [, location] of page.entries) {
            if (!Array.isArray(location) || location.length !== 4) throw Error("搜索 owner 地址无效");
            const [digest, slot, count, extent] = location;
            const { hit } = await this.resolve(
              { payload: { file: "search-result:" + digest, digest, count, extent }, slot },
              signal,
            );
            if (hit.segment?.o !== request.owner) throw Error("搜索 owner 目录与载荷不一致");
            yield hit;
          }
          if (page.next) next.push({ ...request, after: page.next });
        }
        pending = next;
      }
    }
  }
}
