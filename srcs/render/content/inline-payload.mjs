import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { unwrapPayload, wrapPayload } from "../../scripts/page/payload-script.mjs";
import { payloadPackReference } from "../../src/shared/wire/payload-pack.mjs";
import {
  ARTICLE_SHELL_OPEN,
  articleShellFile,
  INLINE_PAYLOAD_ENCODING,
} from "../../src/shared/wire/inline-payload.mjs";

/** Short introductory paragraphs often occupy different physical packs.
 * Seed the existing digest cache without changing the article's DOM. A
 * live patch can then replace a shard without inheriting stale inline text. */
async function openingParagraphs(shell, readPack) {
  const markers =
    /<div id="(airi-shard-\d+)" class="content-shard" [^>]*?data-shard-bytes="(\d+)"[^>]*?data-shard-file="(content-shards\/[a-f0-9]{64}\.bin#airi-payload=\d+,\d+)" data-shard-digest="([a-f0-9]{64})"><\/div>/gu;
  const packs = new Map(),
    requests = [];
  let remaining = 32 * 1024;
  for (const match of shell.slice(0, 64 * 1024).matchAll(markers)) {
    const [, id, size, address, digest] = match;
    if (id !== "airi-shard-" + requests.length || Number(size) > remaining) break;
    remaining -= Number(size);
    const { file, location } = payloadPackReference(address);
    if (!packs.has(file))
      packs.set(
        file,
        readPack(file, location.pack).then((bytes) => bytes && unwrapPayload(bytes)),
      );
    requests.push({ file, location, digest });
    if (requests.length === 16) break;
  }
  await Promise.all(packs.values());
  const opening = [];
  for (const { file, location, digest } of requests) {
    const pack = await packs.get(file);
    if (!pack) continue;
    const raw = pack.subarray(location.offset, location.offset + location.bytes);
    if (createHash("sha256").update(wrapPayload(raw)).digest("hex") === digest)
      opening.push([digest, raw.toString("base64")]);
  }
  return opening;
}

/** Some publication gateways discard Content-Encoding. Keep a large sharded
 * article's repeated controls and resource addresses in one compressed record.
 * The page title, navigation, entry and search seed stay directly readable. */
export async function compactArticleShell(html, readPack, storeShell) {
  const article = '<article class="content">';
  const at = html.indexOf(article);
  if (at < 0) return html;
  const seed = html.indexOf('<script id="airi-page-search"', at);
  if (seed < 0) return html;
  const end = html.lastIndexOf("</article>", seed);
  let start = at + article.length;
  if (end - start < 128 * 1024) return html;
  if (html.startsWith('<h1 class="document-title"', start)) {
    const title = html.indexOf("</h1>", start);
    if (title > start && title < end) start = title + "</h1>".length;
  }
  const shell = html.slice(start, end);
  if (!shell.includes("data-shard-file=") || /<script\b/iu.test(shell)) return html;
  const packed = encodeInlinePayload(shell);
  if (!packed.startsWith('{"encoding":')) return html;
  const opening = await openingParagraphs(shell, readPack);
  let prefix = html.slice(0, start);
  let record = JSON.parse(packed);
  // On the live gateway only content-addressed objects survive a return visit.
  // Avoid a separate round trip for smaller records.
  if (storeShell && packed.length >= 256 * 1024) {
    const { data, ...metadata } = record;
    const digest = await storeShell(wrapPayload(Buffer.from(data, "base64")));
    record = { digest, ...metadata };
    prefix = prefix.replace(/<html\b/u, '<html data-article-preload="' + articleShellFile(digest) + '"');
  }
  if (opening.length) record.opening = opening;
  return prefix + ARTICLE_SHELL_OPEN + JSON.stringify(record) + "</script>" + html.slice(end);
}

/** Compress only when the delivered JSON is smaller, preserving legacy strings
 * for tiny shards. Content-addressed page identity covers these exact bytes. */
export function encodeInlinePayload(text) {
  const plain = JSON.stringify(text).replaceAll("<", "\\u003c");
  return packIfSmaller(text, plain);
}

/** The input is already serialized JSON. Small records keep their original shape. */
export function compactInlineJson(text) {
  if (text.startsWith('{"encoding":"' + INLINE_PAYLOAD_ENCODING + '"')) return text;
  return packIfSmaller(text, text);
}

function packIfSmaller(text, plain) {
  if (plain.length < 1024) return plain;
  const raw = Buffer.from(text, "utf8");
  const packed = JSON.stringify({
    encoding: INLINE_PAYLOAD_ENCODING,
    bytes: raw.length,
    data: gzipSync(raw, { level: 6, mtime: 0 }).toString("base64"),
  });
  return packed.length < Buffer.byteLength(plain) ? packed : plain;
}

/** Compact the delivered marker after the compiler has streamed its outline rows. */
export function compactReaderNavigation(html) {
  return html.replace(
    /(<script\b[^>]*\bid="reader-navigation"[^>]*>)([^<]*)(<\/script>)/u,
    (_marker, open, text, close) => open + compactInlineJson(text) + close,
  );
}

/** Standalone search stays inert at boot and is decoded in the existing Worker. */
export function compressInlineSearchSeed(html) {
  const start = html.indexOf('<script id="airi-page-search"');
  if (start < 0) return html;
  const body = html.indexOf(">", start) + 1,
    end = html.indexOf("</script>", body);
  if (!body || end < body) throw Error("Unclosed inline search seed");
  if (html.slice(start, body).includes("data-seed-file")) return html;
  const text = html.slice(body, end);
  if (text.length < 1024 || JSON.parse(text)?.encoding) return html;
  const packed = encodeInlinePayload(text);
  // A JSON string wrapper provides no benefit for an uncompressed JSON seed.
  if (!packed.startsWith('{"encoding":')) return html;
  return html.slice(0, body) + packed + html.slice(end);
}
