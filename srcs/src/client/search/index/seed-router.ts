import { IndexTree } from "../../../shared/search/index-tree.mjs";
import { portableIndexCodec } from "../../../shared/search/index-codec.mjs";
import { logicalAddressLimitsFor } from "../../../shared/logical/logical-addresses.mjs";
import {
  logicalRangeRows,
  logicalRangeRefValid,
  readInlineLogicalRange,
} from "../../../shared/logical/logical-range.mjs";
import {
  checkSearchSeedCandidate,
  checkSearchSeedRouter,
  searchRouteGrams,
  searchRouteKey,
} from "../../../shared/search/search-seed-router.mjs";
import {
  checkSeedTreeNode,
  checkSeedTreeMetadata,
  seedTreeFile,
} from "../../../shared/search/search-seed-tree.mjs";
import { readSeedPayload, retainSeedTextReference, seedFoldProofs } from "./seed-payload";
import type { Segment } from "../engine/types";
import { PUBLIC_CONFIG } from "../../../shared/public-config";
import type { PayloadDirectory } from "../../resources/payload-directory";
import { loadPayloadGroup } from "../../resources/payloads";

export type PageSeedQuery = { text: string; caseSensitive: boolean; owners?: Iterable<string> };
type Range = Parameters<typeof readInlineLogicalRange>[0];

/** Merge ordered page addresses. Only one head and the current bounded range
 * page per posting are resident; no full-document posting Set is constructed. */
async function* mergePostings(
  inputs: AsyncIterable<number>[],
  intersection: boolean,
): AsyncGenerator<number> {
  if (!inputs.length) return;
  const iterators = inputs.map((input) => input[Symbol.asyncIterator]());
  const heads: IteratorResult<number>[] = [];
  try {
    for (const iterator of iterators) heads.push(await iterator.next());
    while (true) {
      if (intersection && heads.some((head) => head.done)) return;
      let value = intersection ? -Infinity : Infinity;
      let live = false;
      for (const head of heads)
        if (!head.done) {
          live = true;
          value = intersection ? Math.max(value, head.value) : Math.min(value, head.value);
        }
      if (!live) return;
      if (intersection && heads.some((head) => head.value !== value)) {
        for (let i = 0; i < heads.length; i++)
          while (!heads[i].done && heads[i].value! < value) heads[i] = await iterators[i].next();
        continue;
      }
      yield value;
      for (let i = 0; i < heads.length; i++)
        if (!heads[i].done && heads[i].value === value) heads[i] = await iterators[i].next();
    }
  } finally {
    await Promise.allSettled(iterators.map((iterator) => iterator.return?.()));
  }
}

export async function* routedSeedPages(
  routerValue: unknown,
  descriptor: { url: string; directory?: PayloadDirectory },
  count: number,
  query: PageSeedQuery,
  signal: AbortSignal,
): AsyncGenerator<Segment[]> {
  signal.throwIfAborted();
  let iterator: AsyncGenerator<number> | undefined;
  const controller = new AbortController(),
    abort = () => controller.abort(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    const router = checkSearchSeedRouter(routerValue),
      base = new URL("../", descriptor.url).href,
      readHash = (hash: string) =>
        readSeedPayload(
          new URL(seedTreeFile(hash), base).href,
          hash,
          controller.signal,
          descriptor.directory,
        ),
      read = async (ref: Range) => {
        const inline = readInlineLogicalRange(ref, portableIndexCodec.digest);
        if (inline) return inline;
        if (ref.file !== seedTreeFile(ref.digest)) throw Error("搜索候选页地址无效");
        return readHash(ref.digest);
      },
      tree = new IndexTree(
        {
          get: async (hash: string) =>
            portableIndexCodec.utf8(portableIndexCodec.canonical(await readHash(hash))),
        },
        logicalAddressLimitsFor(router.terms.root),
        portableIndexCodec,
        { concurrency: PUBLIC_CONFIG.reader.search.networkConcurrency },
      ),
      required = searchRouteGrams(query.text, query.caseSensitive),
      ownerKeys = Array.from(query.owners ?? [], (owner) => searchRouteKey("owner", owner));
    if (router.leaves.extent !== count || !required.length) throw Error("搜索候选目录范围无效");
    const terms = await tree.getMany(router.terms.root, [...required, ...ownerKeys]);
    const posting = (key: string): AsyncIterable<number> => ({
      async *[Symbol.asyncIterator]() {
        const ref = terms.get(key);
        if (ref === undefined) return;
        if (!logicalRangeRefValid(ref)) throw Error("搜索候选倒排无效");
        let previous = -1;
        for await (const row of logicalRangeRows(ref, read, { signal })) {
          if (
            !Number.isSafeInteger(row.value) ||
            row.value <= previous ||
            row.value >= router.leaves.count ||
            row.extent !== 1
          )
            throw Error("搜索候选顺序无效");
          previous = row.value;
          yield row.value;
        }
      },
    });
    const exact = mergePostings(required.map(posting), true),
      candidates = mergePostings([exact, ...ownerKeys.map(posting)], false);
    iterator = candidates[Symbol.asyncIterator]();
    const concurrency = PUBLIC_CONFIG.reader.search.networkConcurrency;
    while (true) {
      signal.throwIfAborted();
      const ordinals: number[] = [];
      while (ordinals.length < concurrency) {
        const next = await iterator.next();
        if (next.done) break;
        ordinals.push(next.value);
      }
      if (!ordinals.length) break;
      // Candidate order remains the posting order, while this bounded frontier
      // shares directory paths and physical byte windows instead of performing
      // a complete address lookup and wire round trip for each result page.
      const prepared = await Promise.allSettled(
        ordinals.map(async (ordinal) => {
          const selected = [];
          for await (const row of logicalRangeRows(router.leaves, read, {
            from: ordinal,
            to: ordinal + 1,
            signal: controller.signal,
          })) {
            const candidate = checkSearchSeedCandidate(row.value);
            if (row.extent !== candidate.ref.count) throw Error("搜索原文页范围无效");
            selected.push(candidate);
          }
          return selected;
        }),
      );
      const failed = prepared.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
      const selected = prepared.flatMap((result) => (result.status === "fulfilled" ? result.value : [])),
        hashes = new Set(selected.flatMap((candidate) => [candidate.header.metadata, candidate.ref.body])),
        compressed = await loadPayloadGroup(
          Array.from(hashes, (digest) => ({ url: new URL(seedTreeFile(digest), base).href, digest })),
          controller.signal,
          descriptor.directory ?? null,
          "parallel",
        ),
        pages = await Promise.allSettled(
          selected.map(async (candidate) => {
            const readPrepared = (hash: string) =>
              readSeedPayload(
                new URL(seedTreeFile(hash), base).href,
                hash,
                controller.signal,
                descriptor.directory,
                compressed.get(hash),
              );
            const [metadata, payload] = await Promise.all([
                readPrepared(candidate.header.metadata),
                readPrepared(candidate.ref.body),
              ]),
              seed = checkSeedTreeMetadata(metadata, candidate.header),
              restore = seedFoldProofs(seed),
              node = checkSeedTreeNode(payload, candidate.ref, candidate.from),
              leaf = {
                url: new URL(seedTreeFile(candidate.ref.body), base).href,
                ref: candidate.ref,
                from: candidate.from,
              };
            return node.rows.map((input: Segment & { s?: number }, slot: number) => {
              const { s, ...source } = restore(input);
              if (!Number.isSafeInteger(s) || s! < 0 || !seed.sections[s!]) throw Error("搜索原文章节无效");
              const projected = { ...source, ...seed.sections[s!] };
              retainSeedTextReference(projected, { leaf, slot });
              return projected;
            });
          }),
        );
      const rejected = pages.find((result) => result.status === "rejected");
      if (rejected?.status === "rejected") throw rejected.reason;
      for (const page of pages) {
        signal.throwIfAborted();
        if (page.status === "fulfilled") yield page.value;
      }
    }
  } finally {
    controller.abort();
    signal.removeEventListener("abort", abort);
    await iterator?.return?.(undefined);
  }
}
