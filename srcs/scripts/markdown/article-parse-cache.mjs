import { parseFragment } from "parse5";

const COMPARE_CHUNK = 8192;
function firstDifference(a, b) {
  let at = 0;
  while (
    at + COMPARE_CHUNK <= a.length &&
    a.slice(at, at + COMPARE_CHUNK) === b.slice(at, at + COMPARE_CHUNK)
  )
    at += COMPARE_CHUNK;
  while (at < a.length && a[at] === b[at]) at++;
  return at;
}
function lastDifference(a, b, start) {
  let at = a.length;
  while (at - COMPARE_CHUNK >= start && a.slice(at - COMPARE_CHUNK, at) === b.slice(at - COMPARE_CHUNK, at))
    at -= COMPARE_CHUNK;
  while (at > start && a[at - 1] === b[at - 1]) at--;
  return at;
}

/** Advisory reuse of one parse5 article in a retained speed-mode renderer.
 * Only a same-length replacement inside one plain text node is patched. All
 * markup, entity, line-ending, topology and position changes parse afresh.
 * The cached tree is never serialized or used as a semantic cache receipt. */
export class ArticleParseCache {
  constructor({ maxSourceCodeUnits = 64 * 2 ** 20, minSourceCodeUnits = 64 * 2 ** 10 } = {}) {
    if (![maxSourceCodeUnits, minSourceCodeUnits].every((n) => Number.isSafeInteger(n) && n >= 0))
      throw Error("invalid article parse cache budget");
    this.maxSourceCodeUnits = maxSourceCodeUnits;
    this.minSourceCodeUnits = minSourceCodeUnits;
    this.entry = null;
  }

  parse(key, tail) {
    if (typeof key !== "string" || !key || typeof tail !== "string")
      throw Error("invalid article parse cache input");
    const old = this.entry;
    if (old?.key === key) {
      const current = tail.slice(0, old.source.length);
      if (current === old.source)
        return { article: old.article, retained: true, reused: true, reason: "same", revision: old.revision };
      const change = this.#patch(old, current, tail);
      if (change)
        return {
          article: old.article,
          retained: true,
          reused: true,
          reason: "text",
          changedNode: change.node,
          change,
          revision: old.revision,
        };
    }
    // A fresh parse supersedes a same-key entry and, when at least as large,
    // any other one. Do not hold that tree through the parse: for the largest
    // pages the two trees together exceed a worker's V8 heap.
    if (old && (old.key === key || tail.length >= old.source.length)) this.entry = null;
    const fragment = parseFragment(tail, { sourceCodeLocationInfo: true });
    const article = fragment.childNodes.find((node) => node.tagName === "article");
    if (article?.sourceCodeLocation) {
      const source = tail.slice(0, article.sourceCodeLocation.endOffset);
      if (source.length >= this.minSourceCodeUnits && source.length <= this.maxSourceCodeUnits) {
        const texts = [];
        const pending = [article];
        while (pending.length) {
          const node = pending.pop();
          if (node.nodeName === "#text" && node.sourceCodeLocation) texts.push(node);
          for (const child of node.childNodes ?? []) pending.push(child);
        }
        texts.sort((a, b) => a.sourceCodeLocation.startOffset - b.sourceCodeLocation.startOffset);
        if (!this.entry || source.length >= this.entry.source.length)
          this.entry = { key, source, article, texts, revision: 0 };
      }
    }
    return { article, retained: this.entry?.article === article, reused: false, reason: "parsed" };
  }

  #patch(entry, current, tail) {
    const before = entry.source;
    if (current.length !== before.length || tail.length < before.length) return false;
    const endTag = entry.article.sourceCodeLocation.endTag;
    if (
      !endTag ||
      current.slice(endTag.startOffset, endTag.endOffset) !==
        before.slice(endTag.startOffset, endTag.endOffset)
    )
      return false;
    const start = firstDifference(before, current);
    if (start === before.length) return false;
    const end = lastDifference(before, current, start);
    if (
      end - start > 4096 ||
      /[<>&\0\r\n\uD800-\uDFFF]/u.test(before.slice(start, end)) ||
      /[<>&\0\r\n\uD800-\uDFFF]/u.test(current.slice(start, end))
    )
      return false;
    // Text locations are disjoint and sorted. A single node must contain the
    // whole difference; otherwise an HTML/entity boundary could have moved.
    let lo = 0,
      hi = entry.texts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (entry.texts[mid].sourceCodeLocation.endOffset <= start) lo = mid + 1;
      else hi = mid;
    }
    const node = entry.texts[lo];
    if (!node) return false;
    if (!["p", "span", "strong", "em", "code"].includes(node.parentNode?.tagName)) return false;
    const { startOffset, endOffset } = node.sourceCodeLocation;
    if (start < startOffset || end > endOffset) return false;
    const oldText = before.slice(startOffset, endOffset);
    const newText = current.slice(startOffset, endOffset);
    if (node.value !== oldText || /[<>&\0\r\n\uD800-\uDFFF]/u.test(newText)) return false;
    node.value = newText;
    entry.source = current;
    entry.revision++;
    return { node, start, end, oldText: before.slice(start, end), newText: current.slice(start, end) };
  }
}
