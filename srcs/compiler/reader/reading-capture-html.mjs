import { stripReaderEntryPreload } from "../../render/reader/preload-reader-entry.mjs";
import { gunzipSync } from "node:zlib";
import { expandArticleShell } from "../../src/shared/wire/inline-payload.mjs";

/** Scan large generated payload scripts without a regexp backtracking stack. */
export function capturePageHtml(html, { stylesheets = false } = {}) {
  html = expandArticleShell(html, gunzipSync);
  const opening = /<script\b/giu,
    closing = /<\/script\s*>/giu,
    parts = [];
  let cursor = 0,
    match;
  while ((match = opening.exec(html))) {
    let end = match.index + match[0].length,
      quote = "";
    for (; end < html.length; end++) {
      const c = html[end];
      if (quote) {
        if (c === quote) quote = "";
      } else if (c === '"' || c === "'") quote = c;
      else if (c === ">") break;
    }
    closing.lastIndex = end + 1;
    const close = closing.exec(html);
    if (!close) break;
    const attrs = html.slice(match.index, end + 1);
    parts.push(html.slice(cursor, match.index));
    if (
      /type=["']application\/json|data-window-content/iu.test(attrs) &&
      !/\bid=["'](?:airi-page-search|reading-map-manifest|reading-layout-seed)["']/iu.test(attrs)
    )
      parts.push(html.slice(match.index, close.index + close[0].length));
    cursor = close.index + close[0].length;
    opening.lastIndex = cursor;
  }
  parts.push(html.slice(cursor));
  const captured = stripReaderEntryPreload(parts.join(""));
  return stylesheets ? captured : captured.replace(/<link\b[^>]*rel=["']stylesheet["'][^>]*>/giu, "");
}
