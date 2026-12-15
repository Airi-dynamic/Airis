/** Bounded reuse for the large Markdown generations inspected repeatedly by source maintenance. */
import { unified } from "unified";
import remarkParse from "remark-parse";

const parser = unified().use(remarkParse);
const cache = new Map();
const MAX_ENTRIES = 2;
const MAX_SOURCE_BYTES = 48 * 1024 * 1024;
let sourceBytes = 0;

/** An optional same-invocation consumer must not parse just to obtain a handoff. */
export function existingSourceMarkdownAst(markdown) {
  return cache.get(markdown)?.tree ?? null;
}

export function sourceMarkdownAst(markdown) {
  const hit = cache.get(markdown);
  if (hit) {
    cache.delete(markdown);
    cache.set(markdown, hit);
    return hit.tree;
  }
  const tree = parser.parse(markdown);
  const bytes = Buffer.byteLength(markdown);
  if (bytes > MAX_SOURCE_BYTES) return tree;
  while (cache.size >= MAX_ENTRIES || (cache.size && sourceBytes + bytes > MAX_SOURCE_BYTES)) {
    const [oldest, value] = cache.entries().next().value;
    cache.delete(oldest);
    sourceBytes -= value.bytes;
  }
  cache.set(markdown, { tree, bytes });
  sourceBytes += bytes;
  return tree;
}
