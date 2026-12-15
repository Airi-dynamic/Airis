import { compactHitRanges } from "../engine/ranges";
import {
  expandQuery,
  queryGrams,
  matchText,
  foldText,
  unpackPostings,
} from "../../../shared/search/search-core.mjs";
import { SearchTransport, type Pack } from "./transport";
import type { SearchRequest, SearchHit } from "../engine/types";
import { PUBLIC_CONFIG } from "../../../shared/public-config";
import { gramCost } from "../../../shared/search/search-cost.mjs";
import { yieldReaderTask } from "../../virtual/cooperative-yield";
function containing(packs: Pack[], key: string | number): Pack | undefined {
  let lo = 0,
    hi = packs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1,
      p = packs[mid];
    if (key < p.first) hi = mid - 1;
    else if (key > p.last) lo = mid + 1;
    else return p;
  }
}
const intersect = (a: Set<number>, b: Set<number>) => new Set([...a].filter((id) => b.has(id)));
/** v5 retrieval reads only candidate text packs, preserving every occurrence. */
export async function searchStaticIndex(
  manifest: any,
  url: string,
  req: SearchRequest,
  signal: AbortSignal,
  transport: SearchTransport,
  emit: (hits: SearchHit[], processed: number, expected: number) => void,
  checkpoint = async () => {},
  phase?: "exact" | "near",
  verifiedExact = new Set<number>(),
  overlay?: {
    excludedDocuments?: ReadonlySet<string>;
    excludedOccurrences?: ReadonlySet<string>;
    document?: string;
    indexUrl?: string;
    versions?: Record<string, string>;
  },
) {
  await checkpoint();
  if (
    manifest.encoding !== "gzip-json-delta-v1" ||
    !Array.isArray(manifest.terms) ||
    !Array.isArray(manifest.texts) ||
    !manifest.meta
  )
    throw Error("静态索引清单损坏");
  const terms = new Map<string, Promise<Map<string, string>>>();
  const visibleRecords =
    Number.isSafeInteger(manifest.visibleRecords) &&
    manifest.visibleRecords >= 0 &&
    manifest.visibleRecords <= manifest.records
      ? manifest.visibleRecords
      : undefined;
  const loadTerms = (pack: Pack) => {
    const identity = String(pack.first);
    if (!terms.has(identity))
      terms.set(
        identity,
        transport.pack(pack, url, signal).then((rows) => new Map(rows.map((row: any) => [row[0], row[1]]))),
      );
    return terms.get(identity)!;
  };
  const posting = async (key: string): Promise<Set<number>> => {
    await checkpoint();
    const pack = containing(manifest.terms, key);
    if (!pack) return new Set();
    const encoded = (await loadTerms(pack)).get(key);
    signal.throwIfAborted();
    return new Set(encoded ? unpackPostings(encoded, req.options.includeFolded, visibleRecords) : []);
  };
  const metaPending = transport.pack(manifest.meta, url, signal);
  // A one-gram/whole-identifier query has no selectivity choice to make.
  // Start its only necessary posting beside metadata, not one RTT afterwards.
  const initial = queryGrams(req.query);
  const direct =
    req.options.wholeWord && /^[a-z_][a-z0-9_]*$/i.test(req.query)
      ? "w:" + req.query.toLowerCase()
      : initial.length === 1
        ? "g:" + initial[0]
        : null;
  if (
    phase !== "near" &&
    direct &&
    !(req.filters?.documents?.length || req.filters?.source || req.filters?.kinds?.length)
  ) {
    const pack = containing(manifest.terms, direct);
    if (pack) void loadTerms(pack).catch(() => {});
  }
  const [meta] = await metaPending;
  if (overlay?.document && (meta.docs?.length !== 1 || meta.docs[0]?.f !== overlay.document))
    throw Error("增量索引文档不匹配");
  const filters = req.filters;
  if (filters && (filters.documents?.length || filters.source || filters.kinds?.length) && !manifest.filters)
    throw Error("此集合索引缺少筛选元信息，请重新构建");
  let allowed: Set<number> | null = null;
  if (filters && (filters.documents?.length || filters.source || filters.kinds?.length)) {
    const groups: Array<(key: string) => boolean> = [];
    if (filters.documents?.length)
      groups.push((k) => k.startsWith("d:") && filters.documents!.includes(k.slice(2)));
    if (filters.kinds?.length) groups.push((k) => k.startsWith("k:") && filters.kinds!.includes(k.slice(2)));
    if (filters.source) groups.push((k) => k.startsWith("s:") && k.slice(2).includes(filters.source!));
    const sets = groups.map(() => new Set<number>());
    for (const pack of manifest.facets ?? []) {
      for (const [key, value] of await transport.pack(pack, url, signal))
        groups.forEach((accept, i) => {
          if (accept(key)) for (const id of unpackPostings(value, req.options.includeFolded)) sets[i].add(id);
        });
    }
    for (const set of sets) allowed = allowed === null ? set : intersect(allowed, set);
    if (!allowed?.size) return;
  }
  const candidates = async (text: string, word = false): Promise<Set<number>> => {
    if (word && /^[a-z_][a-z0-9_]*$/i.test(text)) {
      const ids = await posting("w:" + text.toLowerCase());
      return allowed === null ? ids : intersect(allowed, ids);
    }
    let result: Set<number> | null = allowed;
    const ordered = queryGrams(text).map((gram: string) => ({
      gram,
      cost: gramCost(meta.costs, gram, req.options.includeFolded),
    }));
    if (ordered.some(({ gram, cost }) => cost === 0 || !containing(manifest.terms, "g:" + gram)))
      return new Set();
    const grams = ordered.sort((a, b) => a.cost - b.cost).map(({ gram }) => gram);
    for (let i = 0; i < grams.length; i++) {
      const ids = await posting("g:" + grams[i]);
      result = result === null ? ids : intersect(result, ids);
      // A verified substring pass is cheaper once the candidate set is small.
      if (!result.size) break;
      if (result.size <= PUBLIC_CONFIG.reader.search.candidateBatch) {
        const packs = new Set([...result].map((id) => containing(manifest.texts, id)));
        if (
          [...packs].reduce((n, p) => n + (p?.bytes ?? Infinity), 0) <=
          PUBLIC_CONFIG.reader.search.candidatePackBytes
        )
          break;
      } else if (phase === "exact") {
        // After two selective postings, the preview can already contain a
        // verified exact match. Correlated grams often leave the same text
        // packs unchanged. Spend at most the pending lookup cost on misses
        // before falling back to intersection. Only matching a full row can
        // emit a result. Every remaining gram can only remove candidates.
        if (i === 1 && i + 1 < grams.length && verifiedExact.size && !allowed) {
          const unread = new Set(grams.slice(i + 1).map((gram) => containing(manifest.terms, "g:" + gram)!));
          const bytes = [...unread].reduce((sum, p) => (terms.has(String(p.first)) ? sum : sum + p.bytes), 0);
          if (
            bytes &&
            (await scan(result, true, Math.min(bytes, PUBLIC_CONFIG.reader.search.candidatePackBytes)))
          )
            return new Set();
        }
        // Let the most selective gram rule out misses first. A broad hit can
        // overlap subsequent reads, but never expand an entire long query.
        // Intersection and error reporting still follow selectivity order.
        let remaining = PUBLIC_CONFIG.reader.search.candidatePackBytes;
        let preview: Set<number> | undefined;
        if (i === 0 && !allowed && grams.length > 1) {
          // Posting ids are ordered. A later intersection can only remove ids.
          // Verify a dense first pack directly while the next posting travels.
          const first = containing(manifest.texts, result.values().next().value!);
          const next = containing(manifest.terms, "g:" + grams[1]);
          if (first && next && first.bytes + next.bytes <= remaining) {
            const ids = new Set<number>();
            for (const id of result) {
              if (id > first.last) break;
              ids.add(id);
            }
            if (ids.size > 1) {
              preview = ids;
              remaining -= first.bytes;
            }
          }
        }
        for (
          let j = i + 1;
          j < Math.min(grams.length, i + 1 + PUBLIC_CONFIG.reader.search.networkConcurrency);
          j++
        ) {
          const pack = containing(manifest.terms, "g:" + grams[j]);
          if (!pack || pack.bytes > remaining) break;
          remaining -= pack.bytes;
          void loadTerms(pack).catch(() => {});
        }
        if (preview) await scan(preview, true);
      }
    }
    return result ?? new Set();
  };
  const expanded =
    req.options.approximate && phase !== "exact" ? expandQuery(req.query, meta.vocabulary) : [];
  const seen = new Set<number>();
  let processed = 0;
  const scan = async (ids: Set<number>, preview = false, remaining = Infinity) => {
    const groups = new Map<Pack, Set<number>>();
    for (const id of [...ids].sort((a, b) => a - b)) {
      if (seen.has(id) || (phase === "near" && verifiedExact.has(id))) continue;
      const pack = containing(manifest.texts, id);
      if (!pack) throw Error("正文记录编号无效");
      if (!groups.has(pack)) groups.set(pack, new Set());
      groups.get(pack)!.add(id);
    }
    const entries = [...groups],
      expected = processed + entries.length;
    // Read ahead one network window; consume in deterministic document order.
    const pending = new Map<number, Promise<any>>();
    for (let i = 0; i < entries.length; i++) {
      await checkpoint();
      signal.throwIfAborted();
      for (let j = i; j < Math.min(entries.length, i + PUBLIC_CONFIG.reader.search.networkConcurrency); j++) {
        if (!pending.has(j)) {
          if (entries[j][0].bytes > remaining) break;
          remaining -= entries[j][0].bytes;
          const job = transport.pack(entries[j][0], url, signal);
          job.catch(() => {});
          pending.set(j, job);
        }
      }
      const job = pending.get(i);
      if (!job) return false;
      const rows = await job.catch((error) => {
        // Only the final intersection determines which packs are mandatory.
        if (!preview || signal.aborted) throw error;
        return null;
      });
      if (preview && !rows) return false;
      pending.delete(i);
      for (const id of entries[i][1]) seen.add(id);
      const hits: SearchHit[] = [];
      let required = false;
      let start = performance.now();
      for (const row of rows) {
        signal.throwIfAborted();
        if (!entries[i][1].has(row.id)) continue;
        const match = matchText(row.t, req.query, req.options, expanded, foldText(row.t));
        if (match?.kind === "exact") verifiedExact.add(row.id);
        if (match && !(phase === "near" && match.kind === "exact"))
          for (const [doc, id, section, folded, kind, source, role] of row.o) {
            if (overlay?.excludedDocuments?.has(meta.docs[doc].f)) continue;
            if (overlay?.excludedOccurrences?.has(`${meta.docs[doc].f}\0${id}`)) continue;
            if (folded && !req.options.includeFolded) continue;
            if (
              filters?.documents?.length &&
              !filters.documents.includes(`${manifest.collection}/${meta.docs[doc].f}`)
            )
              continue;
            if (filters?.source && !(source ?? "").includes(filters.source)) continue;
            if (filters?.kinds?.length && !filters.kinds.includes(kind)) continue;
            required = true;
            hits.push({
              id,
              ...match,
              occurrences: match.ranges.length,
              ...compactHitRanges(match.ranges),
              doc: overlay?.versions
                ? {
                    ...meta.docs[doc],
                    version: overlay.versions[meta.docs[doc].f],
                    collection: manifest.collection,
                  }
                : { ...meta.docs[doc], collection: manifest.collection },
              indexUrl: overlay?.indexUrl ?? url,
              segment: {
                id,
                txt: row.t,
                folded: !!folded,
                kind,
                source,
                ...(role ? { role } : {}),
                ...meta.sections[section],
              },
            });
          }
        if (performance.now() - start > PUBLIC_CONFIG.reader.search.indexSliceMs) {
          if (hits.length) emit(hits.splice(0), processed, expected);
          await yieldReaderTask();
          await checkpoint();
          start = performance.now();
        }
      }
      emit(hits, ++processed, expected);
      // A pack with even one visible match is necessary regardless of how
      // many more posting lists we read. Refund its speculative reservation.
      if (required) remaining += entries[i][0].bytes;
      await yieldReaderTask();
    }
    return true;
  };
  if (phase !== "near") await scan(await candidates(req.query, req.options.wholeWord));
  if (expanded.length) {
    let near: Set<number> | null = null;
    for (const choices of expanded) {
      const union = new Set<number>();
      for (const choice of choices) for (const id of await candidates(choice.text, true)) union.add(id);
      near = near === null ? union : intersect(near, union);
      if (!near.size) break;
    }
    await scan(near ?? new Set());
  }
}
