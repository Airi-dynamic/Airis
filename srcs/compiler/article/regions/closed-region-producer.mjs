import { unified } from "unified";
import { materializeSourceContext, materializeContextWeb } from "../../../plugins/sections/context.mjs";
import { markGeneratedWebUnit } from "../../document/domain/generated-web.mjs";
import { toHtml } from "hast-util-to-html";
import rehypeReaderCode from "../../../render/code/rehype-reader-code.mjs";
import { parseReaderRaw } from "../../reader/proofs/reader-raw.mjs";
import {
  remarkSymbols,
  rehypeSymbolCitations,
  prepareSymbolCitationTraversal,
} from "../../symbols/providers/symbols-remark.mjs";
import { rehypeSymbols } from "../../symbols/providers/symbols-line-identity.mjs";
import { canonical, digest } from "../../storage/content-identity.mjs";
import { CompilerSession } from "../../storage/storage-access.mjs";
import { regionSymbolContext, regionContextIdentity } from "../../document/page/region-symbol-context.mjs";
import { certifyImmutable } from "../../kernel/value-runtime.mjs";
import { placeDocumentWebIdentities } from "../../document/input/document-identity-placement.mjs";

export { validRenderedSemanticRegion } from "../../document/page/rendered-region-contract.mjs";
const code = unified().use(rehypeReaderCode);
const symbols = rehypeSymbols();
const resolvers = new Map();
const semanticContexts = new Map();
// Source coordinates describe diagnostics/assembly, not the HTML of a closed
// region. Strip only AST node positions; source ranges inside properties/data
// are semantic input and must remain. A prose insertion should not invalidate
// every subsequent unchanged code/DSL region.
export function semanticRegionNode(node) {
  const { position: _position, children, ...value } = node;
  return children ? { ...value, children: children.map(semanticRegionNode) } : value;
}
export async function loadSemanticContext(task) {
  const key = task.cacheRoot + ":" + task.semanticContext;
  let pending = semanticContexts.get(key);
  if (!pending) {
    pending = (async () => {
      const bytes = await new CompilerSession(task.cacheRoot).store.get(task.semanticContext);
      if (!bytes) throw Error("missing or corrupt semantic context");
      const value = JSON.parse(bytes);
      if (value.version !== 1 || !value.citations) throw Error("invalid semantic context version");
      certifyImmutable(value.citations);
      return value;
    })();
    pending.catch(() => semanticContexts.delete(key));
    if (semanticContexts.size >= 8) semanticContexts.delete(semanticContexts.keys().next().value);
    semanticContexts.set(key, pending);
  }
  return pending;
}
function symbolResolver(options, excerptKey) {
  const key = digest(canonical({ options, excerptKey }));
  let resolver = resolvers.get(key);
  if (!resolver) {
    if (resolvers.size >= 8) resolvers.delete(resolvers.keys().next().value);
    resolvers.set(key, (resolver = remarkSymbols(options, { excerptKey })));
  }
  return resolver;
}

export function semanticRegionInputKey(task) {
  return digest(
    canonical({
      node: semanticRegionNode(task.node),
      context: task.regionContextKey ??
        task.semanticContext ?? { symbols: task.symbols ?? null, citations: task.citations ?? null },
      codeKey: task.codeKey,
      ...(task.webNamespace == null ? {} : { webNamespace: task.webNamespace }),
      ...(task.webLocation == null ? {} : { webLocation: task.webLocation }),
    }),
  );
}

export async function renderBlockRegionUncached(task, { onFreshBlock } = {}) {
  const began = performance.now();
  const semanticInput = task.semanticIR ? semanticRegionInputKey(task) : null;
  if (task.semanticContext) task = { ...task, ...(await loadSemanticContext(task)) };
  const file = { data: { symbols: { citationMap: task.citations ?? {} } } };
  const annotateCitations = task.symbols || Object.keys(file.data.symbols.citationMap).length > 0;
  if (annotateCitations) prepareSymbolCitationTraversal(file);
  const tree = { type: "root", children: [task.node] };
  const symbolOutputs = {};
  let symbolContexts = 0;
  const pending = [{ node: tree, parent: null }];
  while (pending.length) {
    const { node, parent } = pending.pop();
    if (node.data?.deferredSymbols) {
      if (!task.symbols) throw Error("missing region symbols identity");
      const context = node.data.deferredSymbols;
      const mdast = {
        type: "root",
        children: [
          {
            type: "sourceContext",
            data: { hProperties: { ...context.properties } },
            children: [{ type: "code", lang: context.language, meta: context.meta, value: context.code }],
          },
        ],
      };
      const symbolFile = { path: task.sourcePath, value: "", data: {} };
      await symbolResolver(task.symbols, task.excerptKey)(mdast, symbolFile);
      Object.assign(node.properties, mdast.children[0].data.hProperties);
      Object.assign(symbolOutputs, symbolFile.data.symbols.outputs);
      symbolContexts += symbolFile.data.symbols.contexts;
      delete node.data.deferredSymbols;
    }
    if (node.data?.contextPlan) {
      if (node.data.contextPlan.version === 2) {
        if (!parent) throw Error("Context presentation requires an enclosing region");
        const roots = materializeContextWeb(node.data.contextPlan).map(markGeneratedWebUnit);
        parent.children.splice(parent.children.indexOf(node), 1, ...roots);
        continue;
      }
      node.value = materializeSourceContext(node.data.contextPlan);
      delete node.data.contextPlan;
    }
    for (const child of node.children ?? []) pending.push({ node: child, parent: node });
  }
  let highlighted = 0,
    reused = 0,
    highlightComputeMs = 0;
  let processor = code;
  if (task.cacheRoot) {
    const session = new CompilerSession(task.cacheRoot, { force: task.force });
    processor = unified().use(rehypeReaderCode, {
      blockCache: async (input, compute) => {
        let computed = false;
        const result = await session.node(
          "code-block",
          2,
          { input: digest(canonical(input)) },
          [task.codeKey],
          async () => {
            computed = true;
            const started = performance.now();
            try {
              return await compute();
            } finally {
              highlightComputeMs += performance.now() - started;
            }
          },
        );
        if (computed) highlighted++;
        else reused++;
        return result.value;
      },
    });
  }
  await processor.run(tree, file);
  const expanded = performance.now();
  const parsed = parseReaderRaw(tree, file, { hasAuthorHtml: false, fastContextRaw: true });
  if (annotateCitations) rehypeSymbolCitations()(parsed, file);
  symbols(parsed);
  placeDocumentWebIdentities(parsed, task.webNamespace, task.webLocation);
  const normalized = performance.now();
  const html = toHtml(parsed, { allowDangerousHtml: true });
  let block;
  if (task.semanticIR) {
    const { persistSemanticBlock } = await import("../../semantic/blocks/semantic-block-ir.mjs");
    const { paletteOf } = await import("../units/web-fragment.mjs");
    block = await persistSemanticBlock(
      new CompilerSession(task.cacheRoot).store,
      html,
      semanticInput,
      task.node.position,
      { onPublished: onFreshBlock },
    );
    block.palette = paletteOf(html);
  }
  return {
    version: 1,
    ordinal: task.ordinal,
    ...(block ? { block } : { html }),
    highlighted,
    reused,
    symbolOutputs,
    symbolContexts,
    timings: {
      highlightComputeMs,
      highlightMs: expanded - began,
      normalizeMs: normalized - expanded,
      serializeMs: performance.now() - normalized,
      totalMs: performance.now() - began,
    },
  };
}

// Search consumes the canonical normalization and code contract, but has no
// authority to persist a semantic body or publish Web/reading resources.
export const renderBlockRegionSource = (task) => renderBlockRegionUncached({ ...task, semanticIR: false });
export async function resolveRegionTask(task, { onWork } = {}) {
  const frozenContext = task.semanticContext ? await loadSemanticContext(task) : task;
  const context = regionSymbolContext(task.node, frozenContext, { onWork });
  return {
    ...task,
    semanticContext: null,
    ...context,
    ...(frozenContext.webNamespace == null ? {} : { webNamespace: frozenContext.webNamespace }),
    ...(frozenContext.webLocation == null ? {} : { webLocation: frozenContext.webLocation }),
    regionContextKey: regionContextIdentity(context, { onWork }),
  };
}
