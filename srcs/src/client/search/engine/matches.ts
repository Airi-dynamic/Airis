import type { SearchHit, Segment, PageMatchRoot, SearchHitMetadata } from "./types";
import { hitRangeAt, hitRangeCount, hitRanges } from "./ranges";
import { PageMatchReader, type PageMatchPreview } from "../results/page-result-store";
import { matchProjection, type MatchProjection } from "./match-projection";
import type { LogicalRange } from "../../logical/logical-range";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield";

type MatchCoordinate = { root: string; index: number };
export type SearchMatch = { hit: SearchHit; offsets: [number, number]; source?: MatchCoordinate };
export type SearchLocator = { id: string; start: number; end: number; source?: MatchCoordinate };
export function searchLocator(match: SearchMatch): SearchLocator {
  return { id: match.hit.id, start: match.offsets[0], end: match.offsets[1], source: match.source };
}
export type SearchMatchBlock = {
  hit: { id: string; segment?: Omit<Segment, "txt" | "a"> };
  start: number;
  count: number;
  sourceStart: number;
};

/** Grouping currently retains lightweight metadata. Text and offsets stay in
 * the shared paged result; only a requested occurrence becomes a full hit. */
export function pageMatchBlock(hit: SearchHitMetadata, sourceStart: number, count: number): SearchMatchBlock {
  const s = hit.segment;
  return {
    hit: {
      id: hit.id,
      segment: s && {
        id: s.id,
        o: s.o,
        folded: s.folded,
        ...(s.folds ? { folds: s.folds } : {}),
        slug: s.slug,
        d: s.d,
        crumb: s.crumb,
        title: s.title,
        sectionPath: s.sectionPath,
        kind: s.kind,
        source: s.source,
        role: s.role,
      },
    },
    start: sourceStart,
    sourceStart,
    count,
  };
}

export class SearchMatches {
  readonly length: number;
  private records: SearchMatchBlock[];
  private reader?: PageMatchReader;
  private projection?: LogicalRange<SearchMatchBlock>;
  get paged() {
    return !!this.reader;
  }
  get coordinateRoot() {
    return this.reader && this.projection
      ? { matches: this.reader.descriptor.root, projection: this.projection.root }
      : undefined;
  }
  constructor(groups: SearchHit[] = [], projection?: { root: PageMatchRoot; blocks: MatchProjection }) {
    let total = 0;
    this.reader = projection && new PageMatchReader(projection.root);
    this.projection = projection && matchProjection(projection.blocks);
    this.records = groups.map((hit) => {
      const count = hitRangeCount(hit),
        row = { hit, count, start: total, sourceStart: total };
      total += count;
      return row;
    });
    this.length = projection ? projection.blocks.root.extent : total;
  }
  sameProjection(root: PageMatchRoot, blocks: MatchProjection) {
    return (
      this.reader?.descriptor.root.digest === root.root.digest &&
      this.projection?.root.digest === blocks.root.digest
    );
  }
  private blockAt(index: number) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= this.length) throw Error("搜索位置超出范围");
    let lo = 0,
      hi = this.records.length - 1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2);
      if (this.records[mid].start <= index) lo = mid;
      else hi = mid - 1;
    }
    return this.records[lo];
  }
  at(index: number): SearchMatch {
    if (this.reader) throw Error("分页搜索位置需要异步准备");
    const block = this.blockAt(index),
      hit = block.hit as SearchHit;
    return { hit, offsets: hitRangeAt(hit, index - block.start) };
  }
  async read(index: number, signal: AbortSignal): Promise<SearchMatch> {
    signal.throwIfAborted();
    if (!this.reader) return this.at(index);
    const row = await this.projection!.locate(index, signal),
      block = row.value;
    const result = await this.reader.at(block.sourceStart + row.offset, signal);
    if (result.hit.id !== block.hit.id || hitRangeCount(result.hit) !== block.count)
      throw Error("搜索分组与分页载荷不一致");
    return {
      ...result,
      source: { root: this.reader.descriptor.root.digest, index: block.sourceStart + row.offset },
    };
  }
  async preview(index: number, signal: AbortSignal): Promise<PageMatchPreview> {
    signal.throwIfAborted();
    if (!this.reader) return this.at(index);
    const row = await this.projection!.locate(index, signal),
      block = row.value,
      result = await this.reader.previewAt(block.sourceStart + row.offset, signal);
    if (result.hit.id !== block.hit.id || result.count !== block.count)
      throw Error("搜索分组与分页载荷不一致");
    return result;
  }
  /** A filter preserves source order and occurrence coordinates. The same
   * immutable root can restore a selection by its directory path; a different
   * query still uses the stable identity/range lookup below. */
  async restore(locator: SearchLocator, signal: AbortSignal): Promise<number> {
    signal.throwIfAborted();
    const same = ({ hit, offsets }: SearchMatch) =>
      hit.id === locator.id && offsets[0] === locator.start && offsets[1] === locator.end;
    const coordinate = locator.source;
    if (this.reader && this.projection && coordinate?.root === this.reader.descriptor.root.digest) {
      let low = 0,
        high = this.projection.root.count;
      while (low < high) {
        const middle = Math.floor((low + high) / 2),
          block = await this.projection.get(middle, signal);
        if (block.sourceStart + block.count <= coordinate.index) low = middle + 1;
        else high = middle;
      }
      if (low === this.projection.root.count) return -1;
      for await (const row of this.projection.range(low, low + 1, signal)) {
        const block = row.value;
        if (coordinate.index < block.sourceStart || coordinate.index >= block.sourceStart + block.count)
          return -1;
        const index = row.start + coordinate.index - block.sourceStart;
        return same(await this.read(index, signal)) ? index : -1;
      }
      return -1;
    }
    return this.findIndex(same, signal, (block) => block.hit.id === locator.id);
  }
  async *blocks(signal = new AbortController().signal): AsyncGenerator<SearchMatchBlock> {
    if (!this.projection) {
      yield* this.records;
      return;
    }
    for await (const row of this.projection.range(0, this.projection.root.count, signal)) {
      if (row.extent !== row.value.count) throw Error("搜索投影计数不一致");
      yield { ...row.value, start: row.start };
    }
  }
  async findIndex(
    predicate: (match: SearchMatch) => boolean,
    signal: AbortSignal,
    mayContain: (block: SearchMatchBlock) => boolean = () => true,
  ): Promise<number> {
    const budget = createReaderTaskBudget(signal);
    for await (const block of this.blocks(signal)) {
      const pending = budget();
      if (pending) await pending;
      if (!mayContain(block)) continue;
      const { hit } = await this.read(block.start, signal);
      let index = block.start;
      for (const offsets of hitRanges(hit)) {
        if (predicate({ hit, offsets })) return index;
        index++;
        const pending = budget();
        if (pending) await pending;
      }
    }
    return -1;
  }
  async indices(
    predicate: (match: SearchMatch) => boolean,
    signal: AbortSignal,
    limit = Infinity,
    mayContain: (block: SearchMatchBlock) => boolean = () => true,
  ): Promise<number[]> {
    const budget = createReaderTaskBudget(signal);
    const result: number[] = [];
    for await (const block of this.blocks(signal)) {
      const pending = budget();
      if (pending) await pending;
      if (!mayContain(block)) continue;
      const { hit } = await this.read(block.start, signal);
      let index = block.start;
      for (const offsets of hitRanges(hit)) {
        if (predicate({ hit, offsets })) {
          result.push(index);
          if (result.length >= limit) return result;
        }
        index++;
        const pending = budget();
        if (pending) await pending;
      }
    }
    return result;
  }
}
