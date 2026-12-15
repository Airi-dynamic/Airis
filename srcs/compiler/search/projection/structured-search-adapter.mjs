import { toParse5 } from "hast-util-to-parse5";
import { toHtml } from "hast-util-to-html";
import { parseFragment } from "parse5";
import { analyzeStructuredPageRegion } from "../../article/blocks/block-page-analysis.mjs";
import { projectSearch } from "../../../src/shared/search/search-projection.mjs";
import { htmlSearchAdapter } from "../../../scripts/search/search-html-adapter.mjs";
import { htmlSearchLocators } from "../../../scripts/search/search-html-locators.mjs";
import { searchMetadata } from "../../../scripts/search/search-metadata.mjs";

/**
 * Experimental HAST -> existing search projection adapter.
 *
 * Conversion is not HTML5 tree construction: table foster parenting, implied
 * elements, invalid paragraph nesting and foreign-content repairs can change
 * DOM locators. A result is deliberately labelled "candidate", never proof that
 * an HTML parse may be removed. compareStructuredSearch provides the per-input
 * equivalence gate; raw/author HTML keeps the normal parser boundary.
 *
 * No authored offset is used as a generated HTML offset.
 */
function inspectTree(tree, { hasAuthorHtml }, counters) {
  if (hasAuthorHtml) return { reason: "author-html", path: [] };
  if (tree?.type !== "root") return { reason: "expected-hast-root", path: [] };
  const ancestors = new WeakSet();
  const pending = [{ node: tree, path: [] }];
  while (pending.length) {
    const { node, path, exit } = pending.pop();
    if (exit) {
      ancestors.delete(node);
      continue;
    }
    counters.nodesInspected++;
    if (!node || typeof node !== "object" || ancestors.has(node))
      return { reason: "invalid-or-cyclic-node", path };
    ancestors.add(node);
    if (path.length > 256) return { reason: "nesting-limit", path };
    if (node.type === "raw") return { reason: "raw-html", path };
    if (!["root", "element", "text", "comment"].includes(node.type))
      return { reason: "unsupported-hast-node", path, type: node.type };
    if (node.type === "text" || node.type === "comment") {
      if (typeof node.value !== "string" || /[\0\r]/u.test(node.value))
        return { reason: "html5-text-normalization", path };
    }
    if (node.type === "element") {
      if (typeof node.tagName !== "string" || !node.tagName) return { reason: "invalid-element", path };
      if (node.tagName === "template" || node.content) return { reason: "template-content", path };
      for (const value of Object.values(node.properties ?? {}))
        for (const item of Array.isArray(value) ? value : [value])
          if (typeof item === "string" && /[\0\r]/u.test(item))
            return { reason: "html5-attribute-normalization", path };
    }
    if (node.children !== undefined && !Array.isArray(node.children))
      return { reason: "invalid-children", path };
    pending.push({ node, path, exit: true });
    for (let i = (node.children?.length ?? 0) - 1; i >= 0; i--)
      pending.push({ node: node.children[i], path: [...path, i] });
  }
  return null;
}

function mergeTextNodes(root, counters) {
  const pending = [root];
  while (pending.length) {
    const node = pending.pop();
    // hast-util-to-parse5 copies author positions. They are not output ranges.
    delete node.sourceCodeLocation;
    if (!node.childNodes) continue;
    const children = [];
    for (const child of node.childNodes) {
      if (child.nodeName === "#text" && child.value === "") {
        counters.emptyTextNodes++;
        continue;
      }
      const previous = children.at(-1);
      if (child.nodeName === "#text" && previous?.nodeName === "#text") {
        previous.value += child.value;
        counters.mergedTextNodes++;
      } else {
        children.push(child);
        pending.push(child);
      }
    }
    node.childNodes = children;
  }
}

/** Snapshot every actual text-node locator, not merely its first node. This is
 * stricter than the page seed and catches visually identical but unaddressable
 * results. Traversal, text normalization, headings and metadata stay shared. */
function recordsFor(article, counters) {
  const { pathOf } = htmlSearchLocators("lazy");
  const records = [];
  for (const segment of projectSearch(article, htmlSearchAdapter)) {
    if (!segment) continue;
    const { refs, rawOffsets: _rawOffsets, ...record } = segment;
    const first = refs.find(Boolean);
    records.push({
      ...record,
      ...searchMetadata(first, htmlSearchAdapter.attr),
      refs: refs.map((node) => node && { path: pathOf(node, article), text: node.value }),
    });
  }
  counters.segments = records.length;
  return records;
}

export function projectStructuredSearch(tree, { hasAuthorHtml = false } = {}) {
  const started = performance.now();
  const counters = { nodesInspected: 0, mergedTextNodes: 0, emptyTextNodes: 0, segments: 0 };
  const diagnostic = inspectTree(tree, { hasAuthorHtml }, counters);
  if (diagnostic) return { status: "fallback", diagnostic, counters };
  const inspectedMs = performance.now() - started;
  // Match the article context consumed by prepareSearchHtml and the browser.
  const article = toParse5({ type: "element", tagName: "article", properties: {}, children: tree.children });
  mergeTextNodes(article, counters);
  const adaptedMs = performance.now() - started - inspectedMs;
  const records = recordsFor(article, counters);
  return {
    status: "candidate",
    records,
    counters,
    timings: { inspectedMs, adaptedMs, totalMs: performance.now() - started },
  };
}

export function projectHtmlSearch(html) {
  if (typeof html !== "string") throw Error("HTML search comparison requires serialized body HTML");
  const parsed = parseFragment("<article>" + html + "</article>");
  const article = parsed.childNodes[0];
  if (parsed.childNodes.length !== 1 || article?.tagName !== "article")
    return { status: "fallback", diagnostic: { reason: "article-context-repaired", path: [] } };
  const counters = { segments: 0 };
  return { status: "parsed", records: recordsFor(article, counters), counters };
}

/** Shadow/equivalence gate, not a performance fast path: the reference parse is
 * intentional and charged. Callers must not discard mismatch diagnostics and
 * publish the candidate. Post-presentation transforms need their own gate. */
export function compareStructuredSearch(tree, html, options) {
  const structured = projectStructuredSearch(tree, options);
  if (structured.status !== "candidate") return structured;
  const started = performance.now();
  const reference = projectHtmlSearch(html);
  const referenceMs = performance.now() - started;
  if (reference.status !== "parsed") return { ...reference, structured, timings: { referenceMs } };
  const mismatches = [];
  const size = Math.max(reference.records.length, structured.records.length);
  for (let index = 0; index < size; index++)
    if (JSON.stringify(reference.records[index]) !== JSON.stringify(structured.records[index]))
      mismatches.push({
        index,
        expected: reference.records[index] ?? null,
        actual: structured.records[index] ?? null,
      });
  return {
    status: mismatches.length ? "mismatch" : "equivalent",
    records: structured.records,
    counters: structured.counters,
    timings: { ...structured.timings, referenceMs },
    mismatches,
  };
}

const proseTags = new Set("span a strong em del s code kbd samp sub sup mark br img wbr".split(" "));
const proseVoids = new Set(["br", "img", "wbr"]);

/** Production admission for a complete generated paragraph/heading. This
 * deliberately excludes raw HTML, tables, foreign content and parser-repaired
 * nesting. Official HAST serialization/property adapters remain authoritative;
 * only their emitted positions are recorded here. No author offsets survive. */
export function prepareStructuredProse(node) {
  if (node?.type !== "element" || !/^(?:p|h[1-6])$/u.test(node.tagName)) return null;
  const counters = { nodesInspected: 0, generatedNodes: 0 };
  if (inspectTree({ type: "root", children: [node] }, { hasAuthorHtml: false }, counters)) return null;
  let offset = 0,
    valid = true;
  const pieces = [];
  const emit = (text) => {
    pieces.push(text);
    offset += text.length;
  };
  const serialize = (item, parent = null, inAnchor = false) => {
    counters.generatedNodes++;
    if (item.type === "text") {
      if (/[\uD800-\uDFFF]/u.test(item.value)) {
        valid = false;
        return null;
      }
      const startOffset = offset;
      emit(toHtml(item));
      return item.value
        ? {
            nodeName: "#text",
            value: item.value,
            parentNode: parent,
            sourceCodeLocation: { startOffset, endOffset: offset },
          }
        : null;
    }
    if (
      item.type !== "element" ||
      (parent && !proseTags.has(item.tagName)) ||
      (item.tagName === "a" && inAnchor) ||
      (proseVoids.has(item.tagName) && item.children?.length)
    ) {
      valid = false;
      return null;
    }
    const shallow = { ...item, children: [], position: undefined };
    const result = toParse5(shallow);
    const names = new Set();
    for (const attr of result.attrs) {
      if (
        !/^[a-z][a-z0-9._:-]*$/u.test(attr.name) ||
        names.has(attr.name) ||
        attr.namespace ||
        attr.prefix ||
        /[\0\r\uD800-\uDFFF]/u.test(attr.value)
      )
        valid = false;
      names.add(attr.name);
    }
    const shell = toHtml(shallow),
      close = proseVoids.has(item.tagName) ? "" : `</${item.tagName}>`;
    if (close && !shell.endsWith(close)) {
      valid = false;
      return null;
    }
    const startOffset = offset;
    emit(close ? shell.slice(0, -close.length) : shell);
    result.parentNode = parent;
    result.sourceCodeLocation = { startOffset, startTag: { startOffset, endOffset: offset } };
    result.childNodes = [];
    for (const child of item.children ?? []) {
      const rendered = serialize(child, result, inAnchor || item.tagName === "a");
      if (!rendered) continue;
      const previous = result.childNodes.at(-1);
      if (rendered.nodeName === "#text" && previous?.nodeName === "#text") {
        previous.value += rendered.value;
        previous.sourceCodeLocation.endOffset = rendered.sourceCodeLocation.endOffset;
      } else result.childNodes.push(rendered);
    }
    if (close) {
      const from = offset;
      emit(close);
      result.sourceCodeLocation.endTag = { startOffset: from, endOffset: offset };
    }
    result.sourceCodeLocation.endOffset = offset;
    return result;
  };
  const root = serialize(node);
  if (!valid) return null;
  const html = pieces.join("");
  // Catch any serializer context rule not admitted by this small grammar.
  if (html !== toHtml(node, { allowDangerousHtml: true })) return null;
  const { timings, ordinal, ...analysis } = analyzeStructuredPageRegion({
    html,
    root,
    certifyBoundary: true,
  });
  return { html, analysis, counters };
}
