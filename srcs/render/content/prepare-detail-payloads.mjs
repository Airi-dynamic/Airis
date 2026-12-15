import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { parseFragment } from "parse5";
import { wrapPayload } from "../../scripts/page/payload-script.mjs";

const summary = /<summary\b(?:[^"'<>]|"[^"]*"|'[^']*')*>[\s\S]*?<\/summary\s*>/gu;
const attr = (node, name) => node.attrs?.find((entry) => entry.name === name)?.value;
const hasClass = (node, name) => (attr(node, "class") ?? "").split(/\s+/u).includes(name);

function addressableDescendant(node) {
  return (node.childNodes ?? []).some(
    (child) =>
      attr(child, "id") !== undefined ||
      attr(child, "data-search-owner") !== undefined ||
      attr(child, "name") !== undefined ||
      ["script", "style", "template"].includes(child.tagName) ||
      addressableDescendant(child),
  );
}

/** The closed summary and its control stay resident. Its hidden annotation
 * body keeps the same search owner, and its exact child markup is loaded
 * only by the disclosure or a search that resolves to that owner. */
export function prepareDetailPayloads(html, emit) {
  const article = /<article\b[^>]*\bclass="[^"]*\bcontent\b[^"]*"[^>]*>/u.exec(html);
  const seed = article ? html.indexOf('<script id="airi-page-search"', article.index) : -1;
  const end = seed < 0 ? -1 : html.lastIndexOf("</article>", seed);
  if (end < 0) return html;
  const start = article.index + article[0].length;
  const body = html.slice(start, end).replace(summary, (raw) => {
    if (!raw.includes('class="dsl-detail-data"')) return raw;
    const node = parseFragment(raw, { sourceCodeLocationInfo: true }).childNodes[0];
    if (!node || node.tagName !== "summary") return raw;
    const children = node.childNodes ?? [];
    if (!children.some((child) => attr(child, "data-dsl-detail-trigger") !== undefined)) return raw;
    const data = children.find((child) => child.tagName === "span" && hasClass(child, "dsl-detail-data"));
    const location = data?.sourceCodeLocation;
    if (
      !location?.startTag ||
      !location.endTag ||
      attr(data, "hidden") === undefined ||
      attr(data, "data-search-boundary") === undefined ||
      attr(data, "data-dsl-detail-resource") !== undefined ||
      addressableDescendant(data)
    )
      return raw;
    const { startTag, endTag } = location;
    const contents = raw.slice(startTag.endOffset, endTag.startOffset);
    // Small annotations are cheaper to keep than to name and fetch separately.
    if (Buffer.byteLength(contents) <= 384) return raw;
    const payload = wrapPayload(gzipSync(Buffer.from(contents), { level: 6, mtime: 0 }));
    const hash = createHash("sha256").update(payload).digest("hex");
    emit(`content-shards/${hash}.bin`, payload);
    return (
      raw.slice(0, startTag.endOffset - 1) +
      ` data-dsl-detail-resource="${hash}">` +
      raw.slice(endTag.startOffset)
    );
  });
  return html.slice(0, start) + body + html.slice(end);
}
