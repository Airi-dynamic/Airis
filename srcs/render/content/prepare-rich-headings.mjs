/** Compact structured headings without moving their semantic anchor or fold
 * control. Only the presentation subtree is deferred; the original markup is
 * retained byte-for-byte in one integrity-named classic-script payload. */
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { parseFragment } from "parse5";
import { wrapPayload, unwrapPayload } from "../../scripts/page/payload-script.mjs";
import {
  LogicalRangeWriter,
  writeLogicalText,
} from "../../compiler/logical/storage/logical-range-writer.mjs";

// Attribute values can contain literal angle brackets and arbitrary attribute
// order. Locate whole tags quote-aware, then inspect class/identity structurally.
const HEADING = /<h([1-6])\b(?:[^"'<>]|"[^"]*"|'[^']*')*>[\s\S]*?<\/h\1\s*>/gu;
const escapeText = (value) => value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
const attr = (node, name) => node?.attrs?.find((item) => item.name === name)?.value ?? null;
const topicOf = (node) => {
  if ((attr(node, "class") ?? "").split(/\s+/u).includes("section-topic")) return node;
  for (const child of node.childNodes ?? []) {
    const topic = topicOf(child);
    if (topic) return topic;
  }
  return null;
};
const textOf = (node) =>
  node.nodeName === "#text" ? node.value : (node.childNodes ?? []).map(textOf).join("");

export function compactRichHeadings(html, emit, { inline = false } = {}) {
  if ((!emit && !inline) || html.includes('id="airi-rich-headings"')) return { html, count: 0 };
  const articleStart = /<article\b[^>]*class="[^"]*\bcontent\b[^"]*"[^>]*>/u.exec(html)?.index ?? -1;
  if (articleStart < 0) return { html, count: 0 };
  const seedAt = html.indexOf('<script id="airi-page-search"', articleStart);
  const articleEnd = html.lastIndexOf("</article>", seedAt < 0 ? html.lastIndexOf("</body>") : seedAt);
  if (articleEnd <= articleStart) return { html, count: 0 };
  const article = html.slice(articleStart, articleEnd);
  const parts = [];
  const entries = [];
  const directory = inline ? null : new LogicalRangeWriter(emit);
  let count = 0,
    textBytes = 0;
  let cursor = articleStart;
  function* headings() {
    for (const match of article.matchAll(HEADING)) {
      const heading = parseFragment(match[0], { sourceCodeLocationInfo: true }).childNodes.find(
        (node) => node.tagName === `h${match[1]}`,
      );
      if ((attr(heading, "class") ?? "").split(/\s+/u).includes("structured-section"))
        yield { match, heading };
    }
  }
  // A short catalogue can stay in the article. Its placeholders, range and
  // address directory otherwise cost an extra round trip on a deep link.
  const stream = headings(),
    opening = [];
  while (opening.length < 41) {
    const next = stream.next();
    if (next.done) break;
    opening.push(next.value);
  }
  if (
    opening.length <= 40 &&
    opening.reduce((n, { match }) => n + Buffer.byteLength(match[0]), 0) <= 32 * 1024
  )
    return { html, count: 0 };
  function* compactable() {
    yield* opening.length > 40 ? opening.slice(20) : opening;
    yield* stream;
  }
  for (const { match, heading } of compactable()) {
    const raw = match[0];
    const id = attr(heading, "id");
    const main = heading?.childNodes?.find(
      (node) =>
        node.tagName === "span" && (attr(node, "class") ?? "").split(/\s+/u).includes("section-heading-main"),
    );
    const location = main?.sourceCodeLocation;
    if (!id || !location) continue;
    const rich = raw.slice(location.startOffset, location.endOffset);
    const topic = topicOf(main);
    const fallback = escapeText(textOf(topic ?? main));
    const index = count;
    /* `aria-label` is allowed to contain a literal `>` (for example
       `unique_ptr<CheckerBase>`). Looking for the first `>` therefore writes
       data-rich-heading into the quoted label and leaves the real heading
       unmarked. parse5 already gives us the exact start-tag boundary; keep
       using that structural position for the rewrite. */
    const openEnd = heading?.sourceCodeLocation?.startTag?.endOffset;
    if (!Number.isInteger(openEnd) || openEnd < 1) continue;
    if (directory) {
      const put = (bytes, hash) => {
        textBytes += bytes.length;
        return emit(bytes, hash);
      };
      const storeField = (text) => (text.length <= 8192 ? text : writeLogicalText(text, put));
      directory.append([id, storeField(rich), storeField(fallback)]);
    } else entries.push([id, rich, fallback]);
    count++;
    const replacement =
      `${raw.slice(0, openEnd - 1)} data-rich-heading="${index}">` +
      raw.slice(openEnd, location.startOffset) +
      `<span class="section-heading-main" data-rich-heading-placeholder="">${fallback}</span>` +
      raw.slice(location.endOffset);
    const at = articleStart + match.index;
    parts.push(html.slice(cursor, at), replacement);
    cursor = at + raw.length;
  }
  if (!count) return { html, count: 0 };
  parts.unshift(html.slice(0, articleStart));
  parts.push(html.slice(cursor));
  const root = directory?.finish();
  const payload = root
    ? null
    : wrapPayload(gzipSync(Buffer.from(JSON.stringify({ v: 1, entries }), "utf8"), { level: 6, mtime: 0 }));
  const digest = root?.digest ?? createHash("sha256").update(payload).digest("hex");
  const file = root?.file;
  const marker = inline
    ? `<script id="airi-rich-headings" type="application/json" data-shard-inline="1" data-shard-digest="${digest}" data-search-ignore>${JSON.stringify({ encoding: "gzip-base64", data: unwrapPayload(payload).toString("base64") })}</script>`
    : `<script id="airi-rich-headings" type="application/json" data-shard-file="${file}" data-shard-digest="${digest}" data-search-ignore>${JSON.stringify({ version: 2, root }).replaceAll("<", "\\u003c")}</script>`;
  const compacted = parts.join("");
  const bodyEnd = compacted.lastIndexOf("</body>");
  if (bodyEnd < 0) throw Error("rich heading page has no closing body");
  return {
    html: compacted.slice(0, bodyEnd) + marker + compacted.slice(bodyEnd),
    count,
    bytes: directory ? directory.bytes + textBytes : payload.length,
  };
}
