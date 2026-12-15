import { readSeedPayload, retainSeedTextReference, seedTextReference, seedFoldProofs } from "./seed-payload";
import { parseInlineSearchSeedAsync } from "../../../shared/wire/inline-payload.mjs";
import { applyPageSearchRowChanges } from "../../../shared/search/page-search-delta.mjs";
import type { Segment } from "../engine/types";
import { logicalRangeRows, readInlineLogicalRange } from "../../../shared/logical/logical-range.mjs";
import { portableIndexCodec } from "../../../shared/search/index-codec.mjs";
import { PUBLIC_CONFIG } from "../../../shared/public-config";
import { routedSeedPages, type PageSeedQuery } from "./seed-router";
import { searchRouteGrams } from "../../../shared/search/search-seed-router.mjs";
import { PayloadDirectory } from "../../resources/payload-directory";
import {
  SEARCH_SEED_COMPOSITION_ENCODING,
  SEARCH_SEED_COMPOSITION_V2_ENCODING,
  isSeedCompositionEncoding,
  checkSeedComposition,
  checkSeedCompositionSource,
} from "../../../shared/search/search-seed-composition.mjs";
import {
  SEARCH_SEED_TREE_ENCODING,
  SEARCH_SEED_TREE_ROWS,
  checkSeedTree,
  checkSeedTreeMetadata,
  readSearchSeedPagesAsync,
  seedTreeRowBytes,
} from "../../../shared/search/search-seed-tree.mjs";
const encodings = [
  SEARCH_SEED_TREE_ENCODING,
  SEARCH_SEED_COMPOSITION_ENCODING,
  SEARCH_SEED_COMPOSITION_V2_ENCODING,
];
const prefixes = encodings.map((encoding) => '{"encoding":' + JSON.stringify(encoding) + ",");
type SeedDescriptor = { url: string; digest: string; directory?: PayloadDirectory };
type SourceRow = Omit<Segment, "slug" | "d" | "crumb" | "title"> & {
  s?: number;
  slug?: string;
  d?: number;
  crumb?: string[];
  title?: string;
};
type Section = Pick<Segment, "slug" | "d" | "crumb" | "title" | "sectionPath">;
type SeedMetadata = {
  v: number;
  foldProofs?: unknown;
  sections?: Section[];
  lexicon?: { v: number; words: string[] };
};
export interface PageSeedSource {
  sections?: Section[];
  vocabulary?: string[];
  pages(signal: AbortSignal, query?: PageSeedQuery): AsyncIterable<SourceRow[]>;
  tree?: { identity: string; source: PageSeedSource };
}
function inlineSource(value: unknown): PageSeedSource {
  const seed = value as SeedMetadata & { b: SourceRow[] };
  if (![1, 2].includes(seed?.v) || !Array.isArray(seed.b)) throw Error("页内索引损坏");
  const restore = seedFoldProofs(seed);
  return {
    sections: seed.sections,
    vocabulary: vocabulary(seed),
    async *pages(signal) {
      for (let from = 0; from < seed.b.length; from += SEARCH_SEED_TREE_ROWS) {
        signal.throwIfAborted();
        yield seed.b.slice(from, from + SEARCH_SEED_TREE_ROWS).map(restore);
      }
    },
  };
}
function vocabulary(seed: SeedMetadata): string[] | undefined {
  const lexicon = seed.lexicon;
  if (
    lexicon !== undefined &&
    (lexicon?.v !== 1 ||
      !Array.isArray(lexicon.words) ||
      lexicon.words.some(
        (word: unknown, i: number) =>
          typeof word !== "string" || !/^[a-z]{4,32}$/.test(word) || (i > 0 && lexicon.words[i - 1] >= word),
      ))
  )
    throw Error("页内词典格式或版本不受支持");
  return lexicon?.words;
}
async function openTreeSource(
  descriptor: SeedDescriptor,
  signal: AbortSignal,
  count?: number,
  options: { readAhead?: number; prefetchRoot?: boolean; direct?: boolean } = {},
): Promise<PageSeedSource> {
  // Current top-level trees use the original direct coarse files. Legacy
  // compositions keep their directory for fine source members.
  const directory = options.direct ? null : descriptor.directory;
  const leafBodies = new WeakMap<object, string>();
  let prefetched: { body: string; value: unknown } | undefined;
  const read = async (body: string, lifetime: AbortSignal) => {
    lifetime.throwIfAborted();
    let value: unknown;
    if (prefetched?.body === body) {
      value = prefetched.value;
      prefetched = undefined;
    } else
      value = await readSeedPayload(
        body === descriptor.digest ? descriptor.url : new URL(body + ".bin", descriptor.url).href,
        body,
        lifetime,
        directory,
      );
    // The tree iterator authenticates each leaf against its original parent.
    const node = value as { kind?: string; rows?: SourceRow[] };
    if (node?.kind === "page-search-seed-rows" && Array.isArray(node.rows)) leafBodies.set(node.rows, body);
    return value;
  };
  const header = checkSeedTree(await read(descriptor.digest, signal));
  if (count !== undefined && header.count !== count) throw Error("组合页搜索来源记录数不一致");
  const [metadata, root] = await Promise.all([
    read(header.metadata, signal),
    options.prefetchRoot ? read(header.root.body, signal) : undefined,
  ]);
  // The next iterator consumes this exact read even when one oversized row
  // does not fit the shared decoded cache.
  if (options.prefetchRoot) prefetched = { body: header.root.body, value: root };
  const seed = checkSeedTreeMetadata(metadata, header) as SeedMetadata,
    restore = seedFoldProofs(seed);
  return {
    sections: seed.sections,
    vocabulary: vocabulary(seed),
    async *pages(lifetime) {
      for await (const page of readSearchSeedPagesAsync(
        header,
        (body: string, signal: AbortSignal) => (body === header.metadata ? metadata : read(body, signal)),
        { signal: lifetime, readAhead: options.readAhead },
      )) {
        const body = leafBodies.get(page.rows);
        if (!body) throw Error("搜索原文页缺少交付身份");
        const leaf = {
          url: new URL(body + ".bin", descriptor.url).href,
          ...(options.direct ? { direct: true as const } : {}),
          ref: {
            body,
            count: page.rows.length,
            bytes: page.rows.reduce((sum: number, row: SourceRow) => sum + seedTreeRowBytes(row), 0),
            height: 0,
          },
          from: page.from,
        };
        yield page.rows.map((row: SourceRow, slot: number) => {
          const restored = restore(row);
          retainSeedTextReference(restored, { leaf, slot });
          return restored;
        });
      }
    },
  };
}

/** Composition order is a lazy descriptor frontier. Nested compositions share
 * the same leaf-source window instead of multiplying prefetch at each level. */
async function* compositionTreeSources(
  descriptor: SeedDescriptor,
  header: ReturnType<typeof checkSeedComposition>,
  signal: AbortSignal,
): AsyncGenerator<{ descriptor: SeedDescriptor; count: number }> {
  const base = new URL("../", descriptor.url).href,
    read = async (ref: Parameters<typeof readInlineLogicalRange>[0]) =>
      readInlineLogicalRange(ref, portableIndexCodec.digest) ??
      (await readSeedPayload(new URL(ref.file, base).href, ref.digest, signal, descriptor.directory));
  for await (const row of logicalRangeRows(header.sources, read, { signal })) {
    const entry = checkSeedCompositionSource(row.value, header.version);
    if (row.extent !== entry.count) throw Error("组合页搜索来源范围不一致");
    const child = {
      url: new URL(entry.seed.file, base).href,
      digest: entry.seed.body,
      directory: descriptor.directory,
    };
    if (isSeedCompositionEncoding(entry.seed.encoding)) {
      const nested = checkSeedComposition(
        await readSeedPayload(child.url, child.digest, signal, child.directory),
        entry.seed.encoding,
      );
      if (nested.count !== entry.count) throw Error("组合页搜索来源记录数不一致");
      yield* compositionTreeSources(child, nested, signal);
    } else yield { descriptor: child, count: entry.count };
  }
}

async function openCompositionSource(
  descriptor: SeedDescriptor & { encoding: string },
  signal: AbortSignal,
  count?: number,
): Promise<PageSeedSource> {
  const header = checkSeedComposition(
    await readSeedPayload(descriptor.url, descriptor.digest, signal, descriptor.directory),
    descriptor.encoding,
  );
  if (count !== undefined && header.count !== count) throw Error("组合页搜索来源记录数不一致");
  return {
    async *pages(lifetime, query) {
      lifetime.throwIfAborted();
      if (query && header.router && searchRouteGrams(query.text, query.caseSensitive).length) {
        yield* routedSeedPages(header.router, descriptor, header.count, query, lifetime);
        return;
      }
      const controller = new AbortController(),
        abort = () => controller.abort(lifetime.reason),
        signal = controller.signal,
        sources = compositionTreeSources(descriptor, header, signal),
        active = new Set<AsyncIterator<SourceRow[]>>();
      lifetime.addEventListener("abort", abort, { once: true });
      type PreparedSource = {
        source: PageSeedSource;
        pages: AsyncIterator<SourceRow[]>;
        first: IteratorResult<SourceRow[]>;
      };
      const prepare = async (entry: {
        descriptor: SeedDescriptor;
        count: number;
      }): Promise<PreparedSource> => {
        const source = await openTreeSource(entry.descriptor, signal, entry.count, {
          readAhead: 1,
          prefetchRoot: true,
        });
        signal.throwIfAborted();
        const pages = source.pages(signal)[Symbol.asyncIterator]();
        active.add(pages);
        return { source, pages, first: await pages.next() };
      };
      const pending: Promise<PromiseSettledResult<PreparedSource>>[] = [];
      let complete = false;
      try {
        while (!complete || pending.length) {
          while (!complete && pending.length < PUBLIC_CONFIG.reader.search.networkConcurrency) {
            const next = await sources.next();
            if (next.done) complete = true;
            else
              pending.push(
                prepare(next.value).then(
                  (value) => ({ status: "fulfilled", value }),
                  (reason) => ({ status: "rejected", reason }),
                ),
              );
          }
          if (!pending.length) break;
          const prepared = await pending.shift()!;
          signal.throwIfAborted();
          if (prepared.status === "rejected") throw prepared.reason;
          const { source, pages, first } = prepared.value;
          let page = first;
          while (!page.done) {
            signal.throwIfAborted();
            // Section ordinals and leaf.from belong to this source. Only the
            // displayed metadata is projected; snippet reads retain its exact leaf.
            yield source.sections
              ? page.value.map((input) => {
                  const { s, ...row } = input,
                    projected = { ...row, ...source.sections![s!] },
                    reference = seedTextReference(input);
                  if (reference) retainSeedTextReference(projected, reference);
                  return projected;
                })
              : page.value;
            page = await pages.next();
          }
          active.delete(pages);
        }
      } finally {
        controller.abort();
        lifetime.removeEventListener("abort", abort);
        await Promise.allSettled([sources.return(undefined), ...pending]);
        await Promise.allSettled([...active].map((pages) => pages.return?.()));
      }
    },
  };
}
/** Opening a current tree reads its root and metadata, not its body. Queries
 * share a byte-bounded decoded-page cache; a cancelled scan owns only its own
 * subscriptions and cannot retire the accepted immutable source. Legacy inline
 * seeds keep their original representation until rebuilt by the compiler. */
export async function openPageSearchSource(
  text: string,
  signal: AbortSignal,
  accepted?: PageSeedSource["tree"],
): Promise<PageSeedSource> {
  if (!prefixes.some((prefix) => text.startsWith(prefix)))
    return inlineSource(await parseInlineSearchSeedAsync(text, signal));
  const descriptor = JSON.parse(text);
  if (
    !encodings.includes(descriptor.encoding) ||
    typeof descriptor.url !== "string" ||
    typeof descriptor.digest !== "string" ||
    !/^[a-f0-9]{64}$/.test(descriptor.digest)
  )
    throw Error("invalid search seed tree source");
  if (descriptor.payloadDirectory)
    descriptor.directory = new PayloadDirectory(descriptor.payloadDirectory, descriptor.payloadBase);
  const identity = JSON.stringify([
    descriptor.url,
    descriptor.digest,
    descriptor.payloadDirectory ?? null,
    descriptor.payloadBase ?? null,
  ]);
  let tree = accepted?.identity === identity ? accepted : undefined;
  if (!tree) {
    const source = await (isSeedCompositionEncoding(descriptor.encoding)
      ? openCompositionSource(descriptor, signal)
      : openTreeSource(descriptor, signal, undefined, { direct: true }));
    tree = { identity, source };
  }
  signal.throwIfAborted();
  const base = tree.source;
  if (descriptor.deltas === undefined) return { ...base, tree };
  if (!Array.isArray(descriptor.deltas) || !Array.isArray(descriptor.sections))
    throw Error("页内增量索引与基线不一致");
  return {
    sections: descriptor.sections,
    tree,
    async *pages(lifetime) {
      async function* originalRows() {
        for await (const page of base.pages(lifetime)) yield* page;
      }
      let rows: AsyncIterable<SourceRow> = originalRows();
      for (const batch of descriptor.deltas) rows = applyPageSearchRowChanges(rows, batch, lifetime);
      let page: SourceRow[] = [];
      for await (const row of rows) {
        lifetime.throwIfAborted();
        page.push(row);
        if (page.length === SEARCH_SEED_TREE_ROWS) {
          yield page;
          page = [];
        }
      }
      if (page.length) yield page;
    },
  };
}
