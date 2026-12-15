import { packPostings } from "./postings/search-postings-codec.mjs";
/** Occurrence-aware candidate directory; final matching still checks tuples. */
export function buildFacets(records, docs, collection) {
  const facets = new Map();
  for (const record of records)
    for (const [doc, , , folded, kind, source] of record.o) {
      for (const key of [`d:${collection}/${docs[doc].f}`, `k:${kind}`, ...(source ? [`s:${source}`] : [])]) {
        if (!facets.has(key)) facets.set(key, [new Set(), new Set()]);
        const [all, visible] = facets.get(key);
        all.add(record.id);
        if (!folded) visible.add(record.id);
      }
    }
  return [...facets]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, sets]) => [key, sets.map((ids) => packPostings([...ids].sort((a, b) => a - b))).join("~")]);
}
