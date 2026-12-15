import { createHash } from "node:crypto";

const PAGE_VERSION_RE = /\sdata-page-version=(['"])[^'"]*\1/u;

/**
 * Page versions describe the complete, deployable HTML rather than only the
 * Markdown source.  Normalising the version attribute itself keeps stamping
 * idempotent and avoids a digest cycle.
 */
export function canonicalPageHtml(html) {
  if (!/<html\b/iu.test(html)) throw new Error("cannot version HTML without an <html> element");
  if (PAGE_VERSION_RE.test(html)) return html.replace(PAGE_VERSION_RE, ' data-page-version=""');
  return html.replace(/<html\b/iu, '<html data-page-version=""');
}

export function computePageVersion(html) {
  return createHash("sha256").update(canonicalPageHtml(html)).digest("hex");
}

export function stampPageVersion(html) {
  const canonical = canonicalPageHtml(html);
  const version = createHash("sha256").update(canonical).digest("hex");
  return canonical.replace(' data-page-version=""', ` data-page-version="${version}"`);
}
