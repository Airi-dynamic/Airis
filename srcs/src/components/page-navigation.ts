/** Pure navigation projection; safe for presentation components and browser bundles. */
import type { TocEntry } from "./types";

/** Only a document title is omitted. A numbered root is a reading section. */
export function* readerTocItems(toc: Iterable<TocEntry>) {
  let first = true;
  for (const item of toc) {
    const omit = first && item.depth === 1 && !item.number;
    first = false;
    if (!omit) yield item;
  }
}

export function computeTocRange(toc: TocEntry[]) {
  const tocItems: TocEntry[] = [];
  let tocMinDepth = 6,
    tocMaxDepth = 1;
  for (const item of readerTocItems(toc)) {
    tocItems.push(item);
    const depth = Math.min(Math.max(item.depth, 1), 6);
    tocMinDepth = Math.min(tocMinDepth, depth);
    tocMaxDepth = Math.max(tocMaxDepth, depth);
  }
  return { tocItems, tocMinDepth: tocItems.length ? tocMinDepth : 1, tocMaxDepth };
}

/** Relative links work below an HTTP base path and in file:// output trees. */
export function relativeDocumentHref(currentSlug: string, targetSlug: string): string {
  const from = currentSlug.split("/").filter(Boolean);
  const to = targetSlug.split("/").filter(Boolean);
  from.pop();
  let shared = 0;
  while (shared < from.length && shared < to.length && from[shared] === to[shared]) shared++;
  const parts = [...Array.from({ length: from.length - shared }, () => ".."), ...to.slice(shared)];
  return `${parts.join("/")}.html`;
}
