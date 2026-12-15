/** Search seed reader and parse5 adapter shared by the producer and indexer.
 * Keep this module independent of page transforms: changing how a page seed is
 * produced must not invalidate an unchanged search body. */
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { unwrapPayload } from "../page/payload-script.mjs";
import { normalizeSearchChunks } from "../../src/shared/search/search-core.mjs";
import { decodeSeedFrame, SEED_FRAME_ENCODING } from "../../src/shared/search/seed-frame.mjs";
import { searchHeadingText } from "../../src/shared/search/search-projection.mjs";
import { parseInlineSearchSeed } from "../../src/shared/wire/inline-payload.mjs";
import {
  SEARCH_SEED_TREE_ENCODING,
  checkSeedTree,
  readSearchSeedTree,
  seedTreeFile,
} from "../../src/shared/search/search-seed-tree.mjs";

const attr = (node, name) => node.attrs?.find((a) => a.name === name)?.value ?? null;
export const htmlSearchAdapter = {
  // The page seed stores text and DOM locators, not character-offset arrays.
  // The reader rebuilds offsets from its live DOM only for highlighting.
  normalize: (chunks) => ({ text: normalizeSearchChunks(chunks, false).text }),
  attr,
  text: (node) => (node.nodeName === "#text" ? node.value : null),
  tag: (node) => node.tagName ?? "",
  children: (node) => node.childNodes ?? [],
  heading: (node) => searchHeadingText(node, htmlSearchAdapter),
};

/** Read the inline seed, or a script-wrapped external seed via readSeed. */
export function readPageSearch(html, readSeed = null) {
  const start = html.indexOf('<script id="airi-page-search"');
  if (start < 0) return null;
  const body = html.indexOf(">", start) + 1,
    end = html.indexOf("</script>", body);
  if (!body || end < body) throw new Error("页内索引未闭合");
  const tag = html.slice(start, body);
  const file = /\bdata-seed-file="([^"]+)"/u.exec(tag)?.[1];
  if (file) {
    // Missing external payloads must fail, not masquerade as an empty corpus.
    if (!readSeed) throw new Error(`页内索引已外置（${file}），readPageSearch 需要 readSeed 回调`);
    const encoding = /\bdata-seed-encoding="([^"]+)"/u.exec(tag)?.[1];
    if (encoding === SEARCH_SEED_TREE_ENCODING) {
      const read = (file, digest) => {
        if (file !== seedTreeFile(digest)) throw Error("invalid search seed tree resource");
        const bytes = readSeed(file);
        if (createHash("sha256").update(bytes).digest("hex") !== digest)
          throw Error("search seed tree resource digest mismatch");
        return JSON.parse(gunzipSync(unwrapPayload(bytes)));
      };
      const digest = /\bdata-seed-digest="([a-f0-9]{64})"/u.exec(tag)?.[1];
      return readSearchSeedTree(checkSeedTree(read(file, digest)), (body) => read(seedTreeFile(body), body));
    }
    const payload = unwrapPayload(readSeed(file));
    let raw;
    if (encoding === SEED_FRAME_ENCODING) raw = decodeSeedFrame(payload, gunzipSync);
    else if (encoding === undefined) raw = gunzipSync(payload);
    else throw Error(`incompatible search seed encoding: ${encoding}`);
    return parseInlineSearchSeed(Buffer.from(raw).toString("utf8"), gunzipSync);
  }
  return parseInlineSearchSeed(html.slice(body, end), gunzipSync);
}
