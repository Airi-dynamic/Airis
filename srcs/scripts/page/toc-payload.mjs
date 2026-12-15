import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { wrapPayload } from "./payload-script.mjs";
import { packTocRecords } from "../../render/reader/toc-record-payload.mjs";
import { tocRangeDelivery } from "./toc-range-delivery.mjs";

/** One producer for static TOC sidecars and native structural updates. An
 * already mounted outline retains markup while declaring the same payload. */
export function produceTocPayload(html, { inline = false } = {}) {
  const match = /<nav\b(?=[^>]*\bdata-reader-outline)[^>]*>[\s\S]*?<\/nav>/u.exec(html);
  if (!match) return { html };
  const original = match[0],
    openingEnd = original.indexOf(">"),
    body = original.slice(openingEnd + 1, -"</nav>".length);
  const payloads = new Map();
  const bytes = wrapPayload(
    gzipSync(Buffer.from(packTocRecords(body, inline ? {} : tocRangeDelivery(payloads)), "utf8"), {
      level: 6,
      mtime: 0,
    }),
  );
  const digest = createHash("sha256").update(bytes).digest("hex"),
    file = "toc-ranges/" + digest + ".bin";
  payloads.set(file, bytes);
  const nav =
    original.slice(0, openingEnd) +
    (inline ? "" : ' data-toc-payload="1"') +
    ` data-shard-file="${file}" data-shard-digest="${digest}">` +
    (inline ? body : "<ul></ul>") +
    "</nav>";
  return {
    html: html.slice(0, match.index) + nav + html.slice(match.index + original.length),
    file,
    digest,
    bytes,
    payloads,
  };
}
