import { compactHitRanges, hitRangeAt, hitRangeCount } from "./ranges";
import { createReaderTaskBudget, yieldReaderTask } from "../../virtual/cooperative-yield";
import {
  expandQuery,
  foldText,
  gramBucket,
  matchText,
  MAX_QUERY,
  normalizeText,
  queryGrams,
  queryNeedsVocabulary,
  tokensOf,
  unpackPostings,
} from "../../../shared/search/search-core.mjs";
import { PUBLIC_CONFIG } from "../../../shared/public-config";
import { gramFilterMayContain, validGramFilter } from "../../../shared/search/search-gram-filter.mjs";
import { SearchTransport } from "../index/transport";
import { PageCorpus } from "../index/page-corpus";
import { SearchVocabularyCandidates } from "../../../shared/search/search-lexicon.mjs";
import { PageResultWriter } from "../results/page-result-store";
import { matchPageBytes } from "../results/match-pages";
import { searchStaticIndex } from "../index/static-index";
import type { SearchHit, SearchRequest, SearchResult, SearchResultDelivery, Segment } from "./types";

const pause = yieldReaderTask;
const check = (signal: AbortSignal) => {
  if (signal.aborted) throw new DOMException("Cancelled", "AbortError");
};
const kindRank: Record<string, number> = { exact: 0, tokens: 1, synonym: 2, typo: 3 };
// A named section about IOContext is a better entry point than a mention
// inside PutIOContext. Keep substring recall and in-page reading order intact.
function globalOrder(query: string) {
  const identifier = /^[a-z_][a-z0-9_]*$/i.test(query);
  const priorities = new WeakMap<SearchHit, number>();
  function priority(hit: SearchHit) {
    const known = priorities.get(hit);
    if (known !== undefined) return known;
    const segment = hit.segment!;
    let embedded = identifier && hit.kind === "exact";
    if (embedded) {
      for (let i = 0; i < hitRangeCount(hit); i++) {
        const [start, end] = hitRangeAt(hit, i);
        if (!/[a-z0-9_]/i.test(segment.txt[start - 1] ?? "") && !/[a-z0-9_]/i.test(segment.txt[end] ?? "")) {
          embedded = false;
          break;
        }
      }
    }
    const role =
      segment.role === "heading"
        ? 0
        : segment.role === "primary" || segment.role === "context-primary"
          ? 1
          : 2;
    const value = (embedded ? 3 : 0) + role;
    priorities.set(hit, value);
    return value;
  }
  return (a: SearchHit, b: SearchHit) =>
    (kindRank[a.kind] ?? 4) - (kindRank[b.kind] ?? 4) ||
    a.score - b.score ||
    priority(a) - priority(b) ||
    a.doc!.f.localeCompare(b.doc!.f) ||
    (a.indexUrl ?? "").localeCompare(b.indexUrl ?? "") ||
    a.id.localeCompare(b.id);
}
const validRelease = (entry: any) =>
  entry &&
  typeof entry.file === "string" &&
  /^search-release-[a-f0-9]{64}\.json$/.test(entry.file) &&
  typeof entry.digest === "string" &&
  entry.file === `search-release-${entry.digest}.json`;
function validateOverlayManifest(manifest: any): void {
  const uniqueStrings = (values: any): values is string[] =>
    Array.isArray(values) &&
    values.every((value) => typeof value === "string") &&
    new Set(values).size === values.length;
  if (
    manifest?.v !== 6 ||
    typeof manifest.collection !== "string" ||
    !validRelease(manifest.base) ||
    !Array.isArray(manifest.overlays) ||
    manifest.overlays.length > 4 ||
    manifest.overlays.some(
      (entry: any) => !validRelease(entry) || typeof entry.document !== "string" || !entry.document,
    ) ||
    new Set(manifest.overlays.map((entry: any) => entry.document)).size !== manifest.overlays.length ||
    !uniqueStrings(manifest.removed) ||
    !uniqueStrings(manifest.documents) ||
    !uniqueStrings(manifest.sources) ||
    !manifest.versions ||
    typeof manifest.versions !== "object" ||
    Array.isArray(manifest.versions) ||
    manifest.documents.some((document: string) => typeof manifest.versions[document] !== "string")
  )
    throw Error("增量索引清单损坏");
  if (
    manifest.catalog !== undefined &&
    (!manifest.catalog ||
      typeof manifest.catalog !== "object" ||
      Array.isArray(manifest.catalog) ||
      Object.keys(manifest.catalog).length !== manifest.documents.length ||
      manifest.documents.some((document: string) => typeof manifest.catalog[document] !== "string"))
  )
    throw Error("增量索引文档目录损坏");
}
function validateRunManifest(manifest: any): void {
  const uniqueStrings = (values: any): values is string[] =>
    Array.isArray(values) &&
    values.every((value) => typeof value === "string" && value.length > 0) &&
    new Set(values).size === values.length;
  if (
    manifest?.v !== 7 ||
    typeof manifest.collection !== "string" ||
    !validRelease(manifest.base) ||
    !Array.isArray(manifest.runs) ||
    manifest.runs.length > 16 ||
    manifest.runs.some(
      (run: any, index: number) =>
        !validRelease(run) ||
        !Number.isSafeInteger(run.level) ||
        run.level < 0 ||
        run.level >= 16 ||
        (run.filter !== undefined && !validGramFilter(run.filter)) ||
        !uniqueStrings(run.documents) ||
        !run.documents.length ||
        (index > 0 && manifest.runs[index - 1].level <= run.level),
    ) ||
    !uniqueStrings(manifest.removed) ||
    !uniqueStrings(manifest.documents) ||
    !uniqueStrings(manifest.sources) ||
    !manifest.versions ||
    typeof manifest.versions !== "object" ||
    Array.isArray(manifest.versions) ||
    manifest.documents.some((id: string) => typeof manifest.versions[id] !== "string") ||
    !manifest.catalog ||
    typeof manifest.catalog !== "object" ||
    Array.isArray(manifest.catalog) ||
    Object.keys(manifest.catalog).length !== manifest.documents.length ||
    manifest.documents.some((id: string) => typeof manifest.catalog[id] !== "string")
  )
    throw Error("分层索引清单损坏");
}
function validateBlockManifest(manifest: any): void {
  const uniqueStrings = (values: any): values is string[] =>
    Array.isArray(values) &&
    values.every((value) => typeof value === "string" && value.length > 0) &&
    new Set(values).size === values.length;
  if (
    manifest?.v !== 8 ||
    typeof manifest.collection !== "string" ||
    !validRelease(manifest.base) ||
    !Array.isArray(manifest.patches) ||
    manifest.patches.length > 4 ||
    manifest.patches.reduce(
      (total: number, patch: any) =>
        total +
        (patch?.touched && typeof patch.touched === "object" && !Array.isArray(patch.touched)
          ? Object.values(patch.touched).reduce<number>(
              (n: number, ids: any) => n + (Array.isArray(ids) ? ids.length : 0),
              0,
            )
          : 0),
      0,
    ) > 4096 ||
    manifest.patches.some(
      (patch: any) =>
        !validRelease(patch) ||
        !validGramFilter(patch.filter) ||
        !patch.touched ||
        typeof patch.touched !== "object" ||
        Array.isArray(patch.touched) ||
        !Object.keys(patch.touched).length ||
        Object.entries(patch.touched).some(
          ([document, ids]) =>
            !document ||
            document.includes("\0") ||
            !uniqueStrings(ids) ||
            !(ids as string[]).length ||
            (ids as string[]).some(
              (id, index) => id.includes("\0") || (index > 0 && (ids as string[])[index - 1] >= id),
            ),
        ),
    ) ||
    !uniqueStrings(manifest.removed) ||
    !uniqueStrings(manifest.documents) ||
    !uniqueStrings(manifest.sources) ||
    !manifest.versions ||
    typeof manifest.versions !== "object" ||
    Array.isArray(manifest.versions) ||
    manifest.documents.some((id: string) => typeof manifest.versions[id] !== "string") ||
    !manifest.catalog ||
    typeof manifest.catalog !== "object" ||
    Array.isArray(manifest.catalog) ||
    Object.keys(manifest.catalog).length !== manifest.documents.length ||
    manifest.documents.some((id: string) => typeof manifest.catalog[id] !== "string")
  )
    throw Error("块级索引清单损坏");
}
export interface SearchStream {
  checkpoint: () => Promise<void>;
  batch: (hits: SearchHit[], progress: string) => void;
  finish: (hits: SearchHit[]) => void;
  versions?: (versions: Record<string, string>) => void;
}
/** The same engine also supplies a cooperative fallback when Workers are blocked. */
export class SearchEngine {
  private transport = new SearchTransport();
  constructor(private onPageReady: () => void = () => {}) {}
  private pageCorpus = new PageCorpus();
  dispose(): void {
    this.pageCorpus.dispose();
    this.folded.clear();
    this.foldedBytes = 0;
    this.pageResults.clear();
    this.pageResultBytes = 0;
  }
  private pagePreparation = 0;
  private folded = new Map<string, { value: ReturnType<typeof foldText>; raw: string; bytes: number }>();
  private foldedBytes = 0;
  private pageResults = new Map<string, { result: SearchResult; bytes: number }>();
  private pageResultBytes = 0;
  private preparedGlobal = new WeakMap<Segment, ReturnType<typeof foldText>>();
  private results = new Map<
    string,
    { hits: SearchHit[]; progress: string; bytes: number; versions: Record<string, string> }
  >();
  private resultBytes = 0;
  private resultEpoch = 0;

  private load(url: string, signal: AbortSignal, digest = ""): Promise<any> {
    return this.transport.load(url, signal, digest ? { file: url, digest, bytes: 0 } : undefined);
  }

  /** Opening collection search gives us the time it takes to type the query.
   * Share only its mandatory manifest chain. No site fan-out, terms or text. */
  async prepareCollection(url: string, signal: AbortSignal) {
    const manifest = await this.load(url, signal);
    if (manifest.v !== 8) return;
    validateBlockManifest(manifest);
    const base = new URL(manifest.base.file, url).href;
    const release = await this.load(base, signal, manifest.base.digest);
    if (
      release.v === 5 &&
      release.collection === manifest.collection &&
      release.meta?.bytes <= PUBLIC_CONFIG.reader.search.candidatePackBytes
    )
      await this.transport.pack(release.meta, base, signal);
  }

  async run(
    req: SearchRequest,
    signal: AbortSignal,
    emit: SearchResultDelivery,
    stream?: SearchStream,
  ): Promise<SearchResult> {
    return this.execute(req, signal, emit, stream);
  }

  private async execute(
    req: SearchRequest,
    signal: AbortSignal,
    emit: SearchResultDelivery,
    stream?: SearchStream,
  ): Promise<SearchResult> {
    check(signal);
    if (req.retryResources) {
      this.transport.refreshManifests();
      this.results.clear();
      this.resultBytes = 0;
      this.resultEpoch++;
    }
    for (const { url, file } of req.files ?? []) this.transport.files.set(url, file);
    const query = normalizeText(req.query);
    if (query.length > MAX_QUERY) throw new Error(`搜索词最多 ${MAX_QUERY} 个字符`);
    if (req.op === "catalog") {
      const documents: Array<{ id: string; title: string; collection: string; path: string }> = [],
        collections: Array<{ name: string; file: string }> = [],
        seen = new Set<string>();
      const visit = async (url: string, version?: string) => {
        if (seen.has(url) || seen.size >= 64) throw Error("集合清单循环或过大");
        seen.add(url);
        const m = await this.transport.load(url, signal, undefined, version);
        if (Array.isArray(m.collections)) {
          for (const entry of m.collections) {
            collections.push({ name: entry.name, file: new URL(entry.file, url).href });
            await visit(new URL(entry.file, url).href, entry.version);
          }
        } else if (m.v === 7 || m.v === 8) {
          if (m.v === 8) validateBlockManifest(m);
          else validateRunManifest(m);
          for (const id of m.documents)
            documents.push({
              id: `${m.collection}/${id}`,
              title: m.catalog[id],
              collection: m.collection,
              path: id,
            });
          return;
        } else if (m.v === 6) {
          validateOverlayManifest(m);
          if (m.catalog) {
            for (const id of m.documents)
              documents.push({
                id: `${m.collection}/${id}`,
                title: m.catalog[id],
                collection: m.collection,
                path: id,
              });
            return;
          }
          const excluded = new Set<string>([...m.removed, ...m.overlays.map((entry: any) => entry.document)]);
          const releases = [m.base, ...m.overlays];
          const current = new Map<string, { id: string; title: string; collection: string; path: string }>();
          for (const entry of releases) {
            if (!validRelease(entry)) throw Error("增量索引资源损坏");
            const releaseUrl = new URL(entry.file, url).href;
            const release = await this.transport.load(releaseUrl, signal, {
              file: releaseUrl,
              digest: entry.digest,
              bytes: 0,
            });
            if (release.v !== 5 || release.collection !== m.collection) throw Error("增量索引版本不兼容");
            const [meta] = await this.transport.pack(release.meta, releaseUrl, signal);
            for (const doc of meta.docs) {
              if (entry === m.base && excluded.has(doc.f)) continue;
              if (entry !== m.base && doc.f !== entry.document) throw Error("增量索引文档不匹配");
              if (current.has(doc.f)) throw Error("增量索引文档重复");
              current.set(doc.f, {
                id: `${m.collection}/${doc.f}`,
                title: doc.t,
                collection: m.collection,
                path: doc.f,
              });
            }
          }
          if (current.size !== m.documents.length) throw Error("增量索引文档目录不完整");
          for (const id of m.documents) {
            const doc = current.get(id);
            if (!doc) throw Error("增量索引文档目录不完整");
            documents.push(doc);
          }
        } else if (m.v === 5) {
          const [meta] = await this.transport.pack(m.meta, url, signal);
          for (const doc of meta.docs)
            documents.push({
              id: `${m.collection}/${doc.f}`,
              title: doc.t,
              collection: m.collection,
              path: doc.f,
            });
        } else throw Error("旧索引缺少筛选目录，请重新构建");
      };
      await visit(req.indexUrl!);
      return {
        hits: [],
        total: documents.length,
        complete: true,
        documents,
        collections,
      };
    }
    if (req.op === "page") return this.searchPage(req, query, signal, emit);
    if (!query) return { hits: [], total: 0, complete: true };
    // A cached empty result is just as version-specific as a destination.
    // Resolve once and use the same directory throughout this query.
    const epoch = this.resultEpoch;
    const root = await this.transport.load(req.indexUrl!, signal);
    check(signal);
    const directory = Array.isArray(root.collections) ? root.collections : null;
    const version = directory
      ? directory.every((item: { version?: string }) => item.version) && directory
      : root.version;
    const cacheKey = JSON.stringify([req.indexUrl, query, req.options, req.filters ?? null, version]);
    const cached = version && this.results.get(cacheKey);
    if (cached) {
      this.results.delete(cacheKey);
      this.results.set(cacheKey, cached);
      stream?.batch(cached.hits, cached.progress);
      stream?.finish(cached.hits);
      stream?.versions?.(cached.versions);
      return {
        hits: cached.hits.slice(req.offset ?? 0, (req.offset ?? 0) + Math.min(req.limit ?? 40, 200)),
        total: cached.hits.length,
        complete: true,
        progress: cached.progress,
      };
    }
    const hits: SearchHit[] = [],
      failures: string[] = [];
    const versions: Record<string, string> = {};
    const visitedCollections = new Set<string>();
    const limit = Math.min(req.limit ?? 40, 200),
      offset = Math.max(0, req.offset ?? 0);
    let processed = 0,
      expected = 0,
      legacyUsed = false,
      firstScreen = false,
      lastProgress = 0;
    const searchJobs: Array<(phase: "exact" | "near") => Promise<void>> = [];
    const orderHits = globalOrder(query);
    const snapshot = (complete: boolean, progress: string): SearchResult => ({
      hits: [...hits].sort(orderHits).slice(offset, offset + limit),
      total: hits.length,
      complete,
      progress,
      ...(failures.length ? { error: failures.join("；") } : {}),
    });
    const enqueueV5 = async (
      manifest: any,
      resourceUrl: string,
      canonicalUrl: string,
      excludedDocuments?: ReadonlySet<string>,
      currentVersions?: Record<string, string>,
      document?: string,
      excludedOccurrences?: ReadonlySet<string>,
    ) => {
      if (manifest.v !== 5) throw Error("增量索引版本不兼容");
      const verifiedExact = new Set<number>();
      const job = async (phase?: "exact" | "near") => {
        let previousDone = 0;
        await searchStaticIndex(
          manifest,
          resourceUrl,
          { ...req, query },
          signal,
          this.transport,
          (batch, done, all) => {
            processed += done - previousDone;
            previousDone = done;
            hits.push(...batch);
            stream?.batch(batch, `已核验 ${hits.length} 段；读取候选资源 ${done}/${all}`);
            const ready = !firstScreen && hits.length >= offset + limit;
            if (!stream && (ready || performance.now() - lastProgress >= 50)) {
              firstScreen ||= ready;
              lastProgress = performance.now();
              emit(snapshot(false, `已核验 ${hits.length} 段；读取候选资源 ${done}/${all}`));
            }
          },
          stream?.checkpoint,
          phase,
          verifiedExact,
          {
            excludedDocuments,
            excludedOccurrences,
            document,
            indexUrl: canonicalUrl,
            versions: currentVersions,
          },
        );
      };
      if (stream) searchJobs.push(job);
      else await job();
    };
    let consistent = true;
    const collection = async (url: string, expectedVersion?: string): Promise<void> => {
      check(signal);
      if (visitedCollections.has(url) || visitedCollections.size >= 64)
        throw new Error("集合清单存在循环引用或超出范围");
      visitedCollections.add(url);
      const manifest =
        url === req.indexUrl ? root : await this.transport.load(url, signal, undefined, expectedVersion);
      if (expectedVersion && manifest.version !== expectedVersion) consistent = false;
      if (manifest.version) {
        versions[url] = manifest.version;
        stream?.versions?.({ ...versions });
      }
      check(signal);
      if ([4, 5].includes(manifest.v) && Array.isArray(manifest.collections)) {
        await Promise.all(
          manifest.collections.map(async (entry: any) => {
            try {
              await collection(new URL(entry.file, url).href, entry.version);
            } catch (error) {
              check(signal);
              failures.push(`${entry.name}: ${(error as Error).message}`);
            }
          }),
        );
        return;
      }
      if (manifest.v === 7) {
        validateRunManifest(manifest);
        const excluded = new Set<string>(manifest.removed);
        const ordered = [];
        const requiredGrams = req.options.approximate ? null : queryGrams(query);
        for (let i = manifest.runs.length - 1; i >= 0; i--) {
          const run = manifest.runs[i];
          // An exact search can skip a run only when a required gram is
          // provably absent. Approximate expansions must inspect every run.
          if (!requiredGrams || !run.filter || gramFilterMayContain(run.filter, requiredGrams))
            ordered.push({ entry: run, excluded: new Set(excluded) });
          for (const id of run.documents) excluded.add(id);
        }
        ordered.push({ entry: manifest.base, excluded });
        const loaded = await Promise.all(
          ordered.map(async ({ entry, excluded }) => {
            const releaseUrl = new URL(entry.file, url).href;
            const release = await this.transport.load(releaseUrl, signal, {
              file: releaseUrl,
              digest: entry.digest,
              bytes: 0,
            });
            if (release.collection !== manifest.collection) throw Error("分层索引集合不匹配");
            return { release, releaseUrl, excluded };
          }),
        );
        for (const { release, releaseUrl, excluded } of loaded)
          await enqueueV5(release, releaseUrl, url, excluded, manifest.versions);
        return;
      }
      if (manifest.v === 8) {
        validateBlockManifest(manifest);
        const excluded = new Set<string>(),
          removed = new Set<string>(manifest.removed),
          ordered: Array<{ entry: any; excluded: Set<string> }> = [];
        const requiredGrams = req.options.approximate ? null : queryGrams(query);
        for (let i = manifest.patches.length - 1; i >= 0; i--) {
          const patch = manifest.patches[i];
          if (!requiredGrams || gramFilterMayContain(patch.filter, requiredGrams))
            ordered.push({ entry: patch, excluded: new Set(excluded) });
          for (const [document, ids] of Object.entries(patch.touched))
            for (const id of ids as string[]) excluded.add(`${document}\0${id}`);
        }
        ordered.push({ entry: manifest.base, excluded });
        const loaded = await Promise.all(
          ordered.map(async ({ entry, excluded }) => {
            const releaseUrl = new URL(entry.file, url).href;
            const release = await this.transport.load(releaseUrl, signal, {
              file: releaseUrl,
              digest: entry.digest,
              bytes: 0,
            });
            if (release.collection !== manifest.collection) throw Error("块级索引集合不匹配");
            return { release, releaseUrl, excluded };
          }),
        );
        for (const { release, releaseUrl, excluded } of loaded)
          await enqueueV5(release, releaseUrl, url, removed, manifest.versions, undefined, excluded);
        return;
      }
      if (manifest.v === 6) {
        validateOverlayManifest(manifest);
        const excluded = new Set<string>([
          ...manifest.removed,
          ...manifest.overlays.map((entry: any) => entry.document),
        ]);
        const releases = [...manifest.overlays, manifest.base];
        const loaded = await Promise.all(
          releases.map(async (entry: any) => {
            if (!validRelease(entry)) throw Error("增量索引资源损坏");
            const releaseUrl = new URL(entry.file, url).href;
            const release = await this.transport.load(releaseUrl, signal, {
              file: releaseUrl,
              digest: entry.digest,
              bytes: 0,
            });
            if (release.collection !== manifest.collection) throw Error("增量索引集合不匹配");
            return { entry, releaseUrl, release };
          }),
        );
        for (const { entry, releaseUrl, release } of loaded) {
          await enqueueV5(
            release,
            releaseUrl,
            url,
            entry === manifest.base ? excluded : undefined,
            manifest.versions,
            entry === manifest.base ? undefined : entry.document,
          );
        }
        return;
      }
      if (manifest.v === 5) {
        await enqueueV5(manifest, url, url);
        return;
      }
      if (![3, 4].includes(manifest.v) || !Array.isArray(manifest.docs)) throw new Error("索引格式不受支持");
      if (req.filters?.documents?.length || req.filters?.kinds?.length || req.filters?.source)
        throw Error("此集合索引缺少筛选元信息，请重新构建");
      const asset = (entry: any) => this.load(new URL(entry.file, url).href, signal, entry.digest);
      const vocabulary =
        req.options.approximate && queryNeedsVocabulary(query)
          ? manifest.v === 4
            ? await asset(manifest.lexicon)
            : []
          : [];
      const expanded = req.options.approximate ? expandQuery(query, vocabulary) : [];
      const scan = (doc: any, blocks: Segment[], sections?: any[]) => {
        for (const segment of blocks) {
          if (segment.folded && !req.options.includeFolded) continue;
          const prepared = this.preparedGlobal.get(segment) ?? foldText(segment.txt);
          this.preparedGlobal.set(segment, prepared);
          const match = matchText(segment.txt, query, req.options, expanded, prepared);
          if (match)
            hits.push({
              id: segment.id ?? segment.slug,
              ...match,
              occurrences: match.ranges.length,
              ...compactHitRanges(match.ranges),
              doc,
              segment: sections ? { ...segment, ...sections[(segment as any).s] } : segment,
              indexUrl: url,
            });
        }
      };
      if (manifest.v === 3) {
        if (!req.options.includeFolded)
          throw new Error("旧版索引没有可见性信息，请重新构建，或启用“含折叠”兼容检索");
        legacyUsed = true;
        for (const doc of manifest.docs) {
          check(signal);
          scan(doc, doc.b);
          await pause();
        }
        return;
      }
      if (!Array.isArray(manifest.shards) || !Array.isArray(manifest.buckets))
        throw new Error("索引清单损坏");
      const exactCandidates = async (term: string): Promise<Set<number>> => {
        const lists = await Promise.all(
          queryGrams(term).map(async (gram: string) => {
            const bucket = await asset(manifest.buckets[gramBucket(gram)]);
            return new Set<number>(
              Object.hasOwn(bucket, gram) ? unpackPostings(bucket[gram], req.options.includeFolded) : [],
            );
          }),
        );
        lists.sort((a, b) => a.size - b.size);
        return lists.length
          ? new Set([...lists[0]].filter((id) => lists.every((list) => list.has(id))))
          : new Set();
      };
      const candidates = await exactCandidates(query);
      if (req.options.approximate && expanded.length) {
        let near: Set<number> | null = null;
        for (const choices of expanded) {
          const union = new Set<number>();
          // Sequential groups and bounded synonym/typo expansions bound IO fanout.
          for (const choice of choices) for (const id of await exactCandidates(choice.text)) union.add(id);
          near = near === null ? union : new Set<number>([...near].filter((id: number) => union.has(id)));
        }
        for (const id of near ?? []) candidates.add(id);
      }
      const ids = [...candidates].sort((a, b) => a - b);
      expected += ids.length;
      emit(snapshot(false, `读取候选正文 ${processed}/${expected}`));
      let cursor = 0;
      await Promise.all(
        Array.from({ length: Math.min(4, ids.length) }, async () => {
          while (cursor < ids.length) {
            check(signal);
            const entry = manifest.shards[ids[cursor++]];
            if (!entry) throw new Error("索引分片编号无效");
            const shard = await asset(entry);
            check(signal);
            if (!Array.isArray(shard.b) || !manifest.docs[shard.doc]) throw new Error("正文分片损坏");
            scan(manifest.docs[shard.doc], shard.b, shard.sections);
            processed++;
            const ready = !firstScreen && hits.length >= offset + limit;
            if (ready || performance.now() - lastProgress >= 50 || processed === expected) {
              firstScreen ||= ready;
              lastProgress = performance.now();
              emit(snapshot(false, `读取候选正文 ${processed}/${expected}`));
            }
            await pause();
          }
        }),
      );
    };
    await collection(req.indexUrl!);
    if (stream) {
      const failed = new Set<number>();
      const phase = async (kind: "exact" | "near") =>
        Promise.all(
          searchJobs.map(async (job, index) => {
            if (failed.has(index)) return;
            try {
              await job(kind);
            } catch (error) {
              check(signal);
              failed.add(index);
              failures.push((error as Error).message);
            }
          }),
        );
      await phase("exact");
      if (req.options.approximate) await phase("near");
      // Legacy collections have no incremental occurrence contract.
      stream.batch(hits, `已核验 ${hits.length} 段`);
    }
    check(signal);
    const ranked = [...hits].sort(orderHits);
    const final = {
      hits: ranked.slice(offset, offset + limit),
      total: hits.length,
      complete: true,
      ...(failures.length ? { error: failures.join("；") } : {}),
      progress: failures.length
        ? "部分集合未完成，可重试"
        : legacyUsed
          ? "兼容旧版索引；命中将由目标页正文复核"
          : `已核对 ${processed} 个候选分片`,
    };
    stream?.finish(ranked);
    // Empty results still retain a query key, progress and version map. Charging
    // only hits made distinct no-result queries an unbounded zero-byte cache.
    const metadataBytes =
      cacheKey.length * 2 +
      256 +
      (final.progress?.length ?? 0) * 2 +
      Object.entries(versions).reduce((n, [name, version]) => n + (name.length + version.length) * 2 + 64, 0);
    const bytes = hits.reduce(
      (n, h) =>
        n + (h.segment?.txt.length ?? 0) * 2 + 256 + h.ranges.length * 16 + (h.packedRanges?.byteLength ?? 0),
      metadataBytes,
    );
    if (
      version &&
      consistent &&
      epoch === this.resultEpoch &&
      !failures.length &&
      bytes <= PUBLIC_CONFIG.reader.search.memoryBytes / 2
    ) {
      this.resultBytes -= this.results.get(cacheKey)?.bytes ?? 0;
      this.results.set(cacheKey, { hits: ranked, progress: final.progress!, bytes, versions });
      this.resultBytes += bytes;
      while (this.resultBytes > PUBLIC_CONFIG.reader.search.memoryBytes / 2) {
        const key = this.results.keys().next().value!;
        this.resultBytes -= this.results.get(key)!.bytes;
        this.results.delete(key);
      }
    }
    return final;
  }
  private preparedPage(segment: Segment) {
    const known = this.folded.get(segment.id);
    if (known?.raw === segment.txt) {
      this.folded.delete(segment.id);
      this.folded.set(segment.id, known);
      return known.value;
    }
    if (known) {
      this.foldedBytes -= known.bytes;
      this.folded.delete(segment.id);
    }
    const value = foldText(segment.txt);
    const bytes =
      (segment.id.length + segment.txt.length + value.text.length) * 2 +
      (value.offsets?.length ?? 0) * 24 +
      128;
    const budget = Math.min(8 * 2 ** 20, PUBLIC_CONFIG.reader.search.memoryBytes / 8);
    if (bytes <= budget) {
      this.folded.set(segment.id, { raw: segment.txt, value, bytes });
      this.foldedBytes += bytes;
      while (this.foldedBytes > budget) {
        const first = this.folded.keys().next().value!;
        this.foldedBytes -= this.folded.get(first)!.bytes;
        this.folded.delete(first);
      }
    }
    return value;
  }

  private async searchPage(
    req: SearchRequest,
    query: string,
    signal: AbortSignal,
    emit: SearchResultDelivery,
  ): Promise<SearchResult> {
    const preparation = ++this.pagePreparation;
    const staged = await this.pageCorpus.stageAsync(req, signal);
    check(signal);
    if (preparation !== this.pagePreparation) throw new DOMException("Cancelled", "AbortError");
    this.pageCorpus.commit(staged);
    if (staged.changed) {
      this.pageResults.clear();
      this.pageResultBytes = 0;
      this.onPageReady();
    }
    if (!query) return { hits: [], total: 0, complete: true };
    // Reuse the immutable result and owner index across presentation changes.
    const resultKey = JSON.stringify([query, req.options, req.ownerStates, req.linkedTarget]);
    const cached = this.pageResults.get(resultKey);
    if (cached) {
      this.pageResults.delete(resultKey);
      this.pageResults.set(resultKey, cached);
      return { ...cached.result, hits: [] };
    }
    const budget = createReaderTaskBudget(signal);
    let expanded = req.options.approximate ? expandQuery(query) : [];
    if (req.options.approximate && queryNeedsVocabulary(query)) {
      const terms = expanded
        .map((choices: Array<{ text: string }>) => choices[0].text.toLowerCase())
        .filter((term: string) => /^[a-z]{4,32}$/.test(term));
      const candidates = new SearchVocabularyCandidates(terms);
      if (staged.vocabulary) {
        for (const word of staged.vocabulary) {
          candidates.add(word);
          const pending = budget();
          if (pending) await pending;
        }
      } else {
        for await (const page of this.pageCorpus.scan(staged, signal)) {
          for (const segment of page) {
            for (const word of tokensOf(segment.txt)) {
              if (/^[a-z]{4,32}$/i.test(word)) candidates.add(word.toLowerCase());
              const pending = budget();
              if (pending) await pending;
            }
          }
        }
      }
      expanded = expandQuery(query, candidates.words());
    }
    const target = req.linkedTarget;
    let linkedTarget: Segment | undefined;
    const author = target
      ? (segment: Segment) => {
          if (
            !linkedTarget &&
            segment.id === target.id &&
            Number.isSafeInteger(target.at) &&
            Number.isSafeInteger(target.until) &&
            target.at >= 0 &&
            target.until > target.at &&
            target.until <= segment.txt.length &&
            segment.txt.slice(target.at, target.until) === target.match
          )
            linkedTarget = segment;
        }
      : undefined;
    const states = new Map(req.ownerStates ?? []),
      results = new PageResultWriter(signal);
    let previewed = !req.earlyPageResults || req.options.approximate || !!target;
    let previewHits: SearchHit[] = [];
    const preview = async () => {
      if (previewed || !previewHits.length) return;
      const hits = previewHits.map((hit) => ({ ...hit, ...compactHitRanges(hit.ranges) }));
      previewHits = [];
      // A compiled folded candidate can be rejected by the current reading
      // state. Await that decision before preparing another bounded preview.
      previewed =
        (await emit({
          hits,
          total: hits.reduce((sum, hit) => sum + hitRangeCount(hit), 0),
          complete: false,
          progress: "继续检索全文…",
        })) !== false;
      check(signal);
    };
    for await (const page of this.pageCorpus.scan(
      staged,
      signal,
      author,
      !req.options.approximate && !target
        ? { text: query, caseSensitive: req.options.caseSensitive }
        : undefined,
    )) {
      for (const segment of page) {
        const state = states.get(segment.o ?? "");
        if (!state?.hidden && (!(state?.folded ?? segment.folded) || req.options.includeFolded)) {
          const match = matchText(segment.txt, query, req.options, expanded, this.preparedPage(segment));
          if (match) {
            const hit = { id: segment.id, ...match, segment };
            const flush = results.append(hit);
            if (!previewed) previewHits.push(hit);
            if (flush) await flush;
            if (previewHits.length === 64) await preview();
          }
        }
        const pending = budget();
        if (pending) await pending;
      }
      await preview();
    }
    check(signal);
    if (preparation !== this.pagePreparation) throw new DOMException("Cancelled", "AbortError");
    const result = await results.finish();
    check(signal);
    if (preparation !== this.pagePreparation) throw new DOMException("Cancelled", "AbortError");
    const finished: SearchResult = { ...result, complete: true, ...(linkedTarget ? { linkedTarget } : {}) };
    if (finished.pageMatches) {
      const metadata = (resultKey.length + JSON.stringify(finished).length) * 2;
      const bytes = metadata + matchPageBytes(finished.pageMatches.pages);
      const cacheBudget = 32 * 1024 ** 2;
      if (metadata <= 32 * 1024 && bytes <= cacheBudget) {
        this.pageResults.set(resultKey, { result: finished, bytes });
        this.pageResultBytes += bytes;
        while (this.pageResults.size > 8 || this.pageResultBytes > cacheBudget) {
          const first = this.pageResults.keys().next().value!;
          this.pageResultBytes -= this.pageResults.get(first)!.bytes;
          this.pageResults.delete(first);
        }
      }
    }
    return finished;
  }
}
