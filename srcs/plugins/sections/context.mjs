import { prepareContextIR, contextBodySource, contextCardsInDisplayOrder } from "./context-ir.mjs";
import { parseContext } from "./context-model.mjs";
export {
  parseContextSourceRef,
  parseContextHeader,
  parseContext,
  validateContextModel,
} from "./context-model.mjs";
/** Context presentation and remark source-fence binding. Syntax is a pure domain module. */
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkCjkText from "../markdown/remark-cjk-text.mjs";
import remarkRehype from "remark-rehype";
import { defaultHandlers } from "mdast-util-to-hast";
import rehypeStringify from "rehype-stringify";
import { contextOutput } from "./context-output.mjs";
import { createDocumentWebIdentities, nextDslSequence } from "../dsl/syntax/dsl-sequences.mjs";
import {
  unitTicket,
  transferUnitTicket,
  unitDirectoryFallback,
} from "../../compiler/article/units/unit-reference.mjs";
import { htmlOutput, hastOutput } from "../domain/web-output.mjs";
import { assertContextSourceNode } from "./custom-block-validation.mjs";
import { semanticCodeNodes } from "../../src/shared/dsl/semantic-code.mjs";
import rehypeSemanticInlineCode from "../markdown/rehype-semantic-inline-code.mjs";
import { parseMatrixIR } from "../figures/structure/matrix-ir.mjs";
import { lowerMarkdownTable, lowerMatrixWeb } from "../figures/structure/matrix-render.mjs";

const proseProcessor = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkCjkText)
  .use(remarkRehype, {
    handlers: {
      table: lowerMarkdownTable,
      code(state, node) {
        if (node.lang !== "table" && node.lang !== "matrix") return defaultHandlers.code(state, node);
        return lowerMatrixWeb(parseMatrixIR(node.value, node.meta));
      },
    },
  })
  .use(rehypeSemanticInlineCode)
  .use(rehypeStringify);
// Reuse both the semantic node shape and HAST escaping of the full pipeline.
// Flattening tokens here lost string-part spans when the shared renderer evolved.
const semanticCodeHtml = (value) =>
  proseProcessor.stringify({ type: "root", children: semanticCodeNodes(value) });
const SIMPLE_PROSE = /^[^\p{Cc}\uFEFF`*_~[\]<>\\&#@|]+$/u;
const simpleProse = (source) =>
  SIMPLE_PROSE.test(source) &&
  !/^(?:[-+]\s|\d+[.)]\s|={3,}|-{3,})/u.test(source) &&
  !/(?:https?:\/\/|www\.)/iu.test(source);
/** Single-line plain prose plus single-backtick code spans; all other Markdown stays in remark. */
function simpleInlineOutput(source, out) {
  if (!source || /[\p{Cc}\uFEFF]/u.test(source)) return null;
  const parts = source.split("`");
  if (parts.length % 2 === 0) return null;
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 0) {
      if (parts[i] && !simpleProse(parts[i])) return null;
    } else if (!parts[i] || /^ | $/u.test(parts[i])) return null;
  }
  if (/^(?:[-+]\s|\d+[.)]\s|={3,}|-{3,})/u.test(parts[0])) return null;
  return out.element(
    "p",
    {},
    parts.map((part, index) =>
      index % 2 === 0
        ? out === htmlOutput
          ? part
          : out.text(part)
        : out.element("code", { class: "semantic-inline-code" }, [
            out === htmlOutput ? semanticCodeHtml(part) : semanticCodeNodes(part),
          ]),
    ),
  );
}
export const simpleInline = (source) => simpleInlineOutput(source, htmlOutput);

/** One lexical fast path, with HTML and HAST as alternative encodings. */
function simpleParagraphsOutput(source, out) {
  if (!source.includes("\n\n")) return null;
  const paragraphs = source.split(/\n{2,}/u),
    rendered = [];
  for (const paragraph of paragraphs) {
    if (paragraph !== paragraph.trim()) return null;
    const value = simpleInlineOutput(paragraph, out);
    if (value === null) return null;
    if (rendered.length) rendered.push(out.text("\n"));
    rendered.push(value);
  }
  return out.join(rendered);
}
export const simpleParagraphs = (source) => simpleParagraphsOutput(source, htmlOutput);

/** Reuse only the expensive, fully parsed fragments in a retained compiler.
 * This is an advisory result cache: it never changes the Markdown grammar or
 * the order in which context IDs are assigned by the document renderer. */
export class ContextFragmentCache {
  constructor({ maxBytes = 128 * 2 ** 20, maxEntries = 20000 } = {}) {
    if (
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 0 ||
      !Number.isSafeInteger(maxEntries) ||
      maxEntries < 0
    )
      throw Error("invalid context fragment cache budget");
    this.maxBytes = maxBytes;
    this.maxEntries = maxEntries;
    this.entries = new Map();
    this.bytes = 0;
    this.stats = { hits: 0, misses: 0, evictions: 0 };
  }
  get(key) {
    const entry = this.entries.get(key);
    if (!entry) {
      this.stats.misses++;
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.stats.hits++;
    return entry.value;
  }
  set(key, value) {
    if (!this.maxBytes || !this.maxEntries) return;
    // Conservative serialized-string charge, not a hard V8 heap limit.
    const bytes =
      96 + 2 * (key.length + (typeof value === "string" ? value.length : JSON.stringify(value).length));
    if (bytes > this.maxBytes / 4) return;
    while (
      this.entries.size &&
      (this.entries.size >= this.maxEntries || this.bytes + bytes > this.maxBytes)
    ) {
      const oldest = this.entries.keys().next().value;
      this.bytes -= this.entries.get(oldest).bytes;
      this.entries.delete(oldest);
      this.stats.evictions++;
    }
    this.entries.set(key, { value, bytes });
    this.bytes += bytes;
  }
}

let deferredProse = null;

const persistentFragmentCache =
  process.env.AIRI_COMPILER_PERSISTENT === "1" ? new ContextFragmentCache() : null;
export function contextFragmentCacheStats() {
  return persistentFragmentCache
    ? {
        ...persistentFragmentCache.stats,
        bytes: persistentFragmentCache.bytes,
        entries: persistentFragmentCache.entries.size,
      }
    : null;
}

/** `context` 内的代码上下文正文按普通 Markdown 渲染。 */
export function renderMarkdownFragment(
  markdown,
  { unorderedListsAsOrdered = false, cache = persistentFragmentCache } = {},
) {
  if (typeof markdown !== "string") markdown = contextBodySource(markdown);
  if (deferredProse) return deferredProse(markdown, { unorderedListsAsOrdered });
  const source = markdown.trim();
  const fast = simpleInline(source) ?? simpleParagraphs(source);
  if (fast !== null)
    return unorderedListsAsOrdered ? fast.replaceAll("<ul>", "<ol>").replaceAll("</ul>", "</ol>") : fast;
  const key = cache ? `${Number(unorderedListsAsOrdered)}\0${source}` : null;
  const cached = key === null ? undefined : cache.get(key);
  if (cached !== undefined) return cached;
  const html = String(proseProcessor.processSync(source));
  // “上文”按事件/前提的先后顺序阅读；即使作者采用 `-`，前端也以有序列表呈现。
  const result = unorderedListsAsOrdered
    ? html.replaceAll("<ul>", "<ol>").replaceAll("</ul>", "</ol>")
    : html;
  if (key !== null) cache.set(key, result);
  return result;
}

function renderSourceContext(model) {
  return contextOutput(model, { prose: renderMarkdownFragment });
}

/** Construct a typed template before rendering Markdown prose. Sequence IDs
 * are allocated by the original renderer in the original document order.
 * Sentinels exist only inside this synchronous construction and never enter
 * task keys, stored HTML or published output. */
export function planSourceContext(parsed) {
  parsed = prepareContextIR(parsed);
  if (deferredProse) throw Error("nested Context template planning");
  const source = JSON.stringify(parsed);
  let namespace = 0;
  while (source.includes("airi-prose-" + namespace + ":")) namespace++;
  const prefix = "\u0000airi-prose-" + namespace + ":";
  const jobs = [];
  let template;
  try {
    deferredProse = (markdown, options) => {
      const index = jobs.length;
      jobs.push({
        markdown,
        unorderedListsAsOrdered: options.unorderedListsAsOrdered,
      });
      return prefix + index + "\u0000";
    };
    template = renderSourceContext(parsed);
  } finally {
    deferredProse = null;
  }
  const parts = [];
  let start = 0;
  while (true) {
    const at = template.indexOf(prefix, start);
    if (at < 0) {
      parts.push(template.slice(start));
      break;
    }
    parts.push(template.slice(start, at));
    const end = template.indexOf("\u0000", at + prefix.length);
    const index = Number(template.slice(at + prefix.length, end));
    if (!Number.isSafeInteger(index) || !jobs[index]) throw Error("invalid Context template slot");
    parts.push(jobs[index]);
    start = end + 1;
  }
  if (parts.filter((p) => typeof p !== "string").length !== jobs.length)
    throw Error("Context template lost a prose slot");
  return { version: 1, parts };
}

export function materializeSourceContext(plan) {
  if (plan?.version !== 1 || !Array.isArray(plan.parts)) throw Error("invalid Context plan");
  return plan.parts
    .map((part) =>
      typeof part === "string"
        ? part
        : renderMarkdownFragment(part.markdown, {
            unorderedListsAsOrdered: part.unorderedListsAsOrdered,
          }),
    )
    .join("");
}

/** Body parsing stays deferred until a region is admitted to execution. */
export function renderMarkdownTree(
  markdown,
  { unorderedListsAsOrdered = false, cache = persistentFragmentCache } = {},
) {
  const source = (typeof markdown === "string" ? markdown : contextBodySource(markdown)).trim();
  const fast = simpleInlineOutput(source, hastOutput) ?? simpleParagraphsOutput(source, hastOutput);
  if (fast !== null) return Array.isArray(fast) ? fast : [fast];
  const key = cache ? `tree:${Number(unorderedListsAsOrdered)}\0${source}` : null;
  const cached = key === null ? undefined : cache.get(key);
  if (cached !== undefined) return structuredClone(cached);
  const tree = proseProcessor.runSync(proseProcessor.parse(source));
  const pending = [...tree.children];
  while (pending.length) {
    const node = pending.pop();
    // Body-relative parser offsets are not document author coordinates.
    delete node.position;
    if (unorderedListsAsOrdered && node.tagName === "ul") node.tagName = "ol";
    pending.push(...(node.children ?? []));
  }
  if (key !== null) cache.set(key, structuredClone(tree.children));
  return tree.children;
}

export function planContextWeb(model, { onAllocate } = {}) {
  model = prepareContextIR(model);
  const allocate = createDocumentWebIdentities({ onAllocate });
  const identities = { body: allocate("context", "ctx-content"), details: [] };
  // Reserve occurrence IDs in document order without constructing a Web tree.
  // Only card ownership is traversed; Markdown remains deferred.
  for (const card of contextCardsInDisplayOrder(model))
    if (card.sources.length) identities.details.push(allocate("detail", "context-source"));
  return { version: 2, model, identities };
}

/** A worker receives immutable semantic input plus explicit occurrence IDs.
 * Rendering, text interpretation and HAST allocation happen after admission. */
export function materializeContextWeb(plan) {
  if (plan?.version !== 2) throw Error("invalid Context Web plan");
  const model = prepareContextIR(plan.model),
    ids = plan.identities;
  if (
    !/^ctx-content-[1-9][0-9]*$/u.test(ids?.body ?? "") ||
    !Array.isArray(ids?.details) ||
    ids.details.some((id) => typeof id !== "string" || !/^context-source-[1-9][0-9]*$/u.test(id)) ||
    new Set(ids.details).size !== ids.details.length
  )
    throw Error("invalid Context occurrence identities");
  let bodyUsed = false,
    detailIndex = 0;
  const identities = (namespace, prefix) => {
    if (namespace === "context" && prefix === "ctx-content" && !bodyUsed) {
      bodyUsed = true;
      return ids.body;
    }
    if (namespace === "detail" && prefix === "context-source" && detailIndex < ids.details.length)
      return ids.details[detailIndex++];
    throw Error("Context identity plan does not match its model");
  };
  const roots = contextOutput(model, { out: hastOutput, prose: renderMarkdownTree, identities });
  if (!bodyUsed || detailIndex !== ids.details.length) throw Error("unused Context occurrence identities");
  return roots;
}

/** 把 `context` + 紧随其后的普通源码围栏合成一个保留 Shiki 高亮的 AST 父组件。 */
export function bindContextBlocks(parent, file, onBuildError) {
  if (!Array.isArray(parent?.children)) return;
  for (let i = 0; i < parent.children.length; i++) {
    const node = parent.children[i];
    if (node?.type === "code" && node.lang === "context") {
      const sourceNode = parent.children[i + 1];
      try {
        assertContextSourceNode(sourceNode);
        const ticket = unitTicket(node);
        const position =
          node.position && sourceNode.position
            ? { start: node.position.start, end: sourceNode.position.end }
            : undefined;
        if (ticket?.inherited) {
          for (const allocation of ticket.inherited.allocations)
            if (nextDslSequence(allocation.namespace) !== allocation.sequence)
              unitDirectoryFallback("public Context allocation changed");
          const reference = { type: "compiledUnitReference", position };
          transferUnitTicket(node, reference);
          parent.children.splice(i, 2, reference);
          continue;
        }
        const parsed = prepareContextIR(
          node.data?.reviewContext ?? node.data?.domainModel ?? parseContext(node.value),
        );
        for (const warning of parsed.symbolWarnings ?? []) file?.message?.(warning, node);
        const context = {
          type: "sourceContext",
          ...(position ? { position } : {}),
          data: {
            hName: "section",
            hProperties: {
              className: ["source-context", "context-host"],
              dataSource: parsed.source,
              dataRange: parsed.range,
              dataSymbol: parsed.symbol || undefined,
              ...(file?.data?.sourceProofUnverified?.some(
                (item) =>
                  item.source === parsed.source &&
                  (item.range ?? "") === parsed.range &&
                  item.markdownLine === sourceNode.position?.start.line,
              )
                ? { dataSourceStatus: "unverified" }
                : {}),
            },
          },
          children: [
            file?.data?.contextWeb
              ? {
                  type: "contextPresentation",
                  data: {
                    contextPlan: planContextWeb(parsed, {
                      onAllocate: (allocation) => ticket?.allocations.push(allocation),
                    }),
                    deferred: Boolean(file.data.deferContextProse),
                  },
                }
              : file?.data?.deferContextProse
                ? {
                    type: "html",
                    value: "",
                    data: { contextPlan: planSourceContext(parsed) },
                  }
                : { type: "html", value: renderSourceContext(parsed) },
            sourceNode,
          ],
        };
        transferUnitTicket(node, context);
        parent.children.splice(i, 2, context);
      } catch (error) {
        if (error.code === "UNIT_DIRECTORY_COMPATIBILITY") throw error;
        onBuildError(node, file, "context", error);
      }
      continue;
    }
    bindContextBlocks(node, file, onBuildError);
  }
}
