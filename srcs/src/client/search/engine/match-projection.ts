import { createLogicalRangeBuilder } from "../../logical/logical-range-build";
import { LogicalRange, type LogicalRangeRef } from "../../logical/logical-range";
import { MatchPageStore, matchPageBytes, type MatchPages } from "../results/match-pages";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield";
import type { SearchMatchBlock } from "./matches";

/** Accepted candidates retain their source coordinate in the ordinary range
 * grammar. Text/ranges and the lightweight visibility projection are separate
 * immutable roots, rather than one growing candidate array in the page. */
export type MatchProjection = { root: LogicalRangeRef; kinds: number; pages: MatchPages };
const kindBit = (kind: string) => (kind === "prose" ? 1 : kind === "code" ? 2 : kind === "dsl" ? 4 : 8);
export class MatchProjectionWriter {
  private store = new MatchPageStore();
  private kinds = 0;
  private builder: ReturnType<typeof createLogicalRangeBuilder<SearchMatchBlock>>;
  constructor(signal: AbortSignal) {
    this.builder = createLogicalRangeBuilder(signal, {
      pageRows: 128,
      pageBytes: 64 * 1024,
      write: this.store.write,
    });
  }
  append(block: SearchMatchBlock) {
    this.kinds |= kindBit(block.hit.segment?.kind ?? "prose");
    return this.builder.append({ value: block, extent: block.count });
  }
  async finish(): Promise<MatchProjection> {
    return { root: await this.builder.snapshot(), kinds: this.kinds, pages: this.store.pages };
  }
}
export function matchProjection({ root, pages }: MatchProjection) {
  return new LogicalRange<SearchMatchBlock>(
    root,
    document.baseURI,
    undefined,
    null,
    new MatchPageStore(pages).read,
  );
}
export async function filterMatchProjection(
  projection: MatchProjection,
  kinds: string[],
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (!kinds.length) return projection;
  if (kinds.every((kind) => kind === "prose" || kind === "code" || kind === "dsl")) {
    const mask = kinds.reduce((bits, kind) => bits | kindBit(kind), 0);
    if (!(projection.kinds & ~mask)) return projection;
    if (!(projection.kinds & mask)) return new MatchProjectionWriter(signal).finish();
  }
  const source = matchProjection(projection),
    writer = new MatchProjectionWriter(signal),
    budget = createReaderTaskBudget(signal);
  for await (const row of source.range(0, projection.root.count, signal)) {
    if (row.extent !== row.value.count) throw Error("搜索投影计数不一致");
    if (kinds.includes(row.value.hit.segment?.kind ?? "prose")) {
      const pending = writer.append(row.value);
      if (pending) await pending;
    }
    const pending = budget();
    if (pending) await pending;
  }
  return writer.finish();
}

/** Cache immutable page handles, never decoded candidate tables. A semantic corpus revision or
 * a different folded-content option cannot reuse another visibility proof. */
export class MatchProjectionCache {
  private entries = new Map<string, { root: MatchProjection; bytes: number }>();
  private bytes = 0;
  key(digest: string, revision: number, includeFolded: boolean) {
    return JSON.stringify([digest, revision, includeFolded]);
  }
  get(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.root;
  }
  put(key: string, root: MatchProjection) {
    const metadata = (key.length + JSON.stringify(root).length) * 2;
    const bytes = metadata + matchPageBytes(root.pages);
    const budget = 16 * 1024 ** 2;
    if (metadata > 16 * 1024 || bytes > budget) return;
    const prior = this.entries.get(key);
    if (prior) this.bytes -= prior.bytes;
    this.entries.delete(key);
    this.entries.set(key, { root, bytes });
    this.bytes += bytes;
    while (this.entries.size > 8 || this.bytes > budget) {
      const first = this.entries.keys().next().value!;
      this.bytes -= this.entries.get(first)!.bytes;
      this.entries.delete(first);
    }
  }
  clear() {
    this.entries.clear();
    this.bytes = 0;
  }
}
