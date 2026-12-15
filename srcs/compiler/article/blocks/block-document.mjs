import { documentInput, readDocumentInput } from "../../document/input/document-input.mjs";
import { ContentStore } from "../../storage/storage-access.mjs";
import { captureRegionDemand } from "../demand/demand-capture.mjs";
import { bindDemandCompletion, bindDemandProgress } from "../demand/demand-plan.mjs";
import rehypeRaw from "rehype-raw";
import { persistSemanticRegionContext } from "../../semantic/article/semantic-region-context.mjs";
import {
  documentWebId,
  placeDocumentWebIdentities,
} from "../../document/input/document-identity-placement.mjs";
import { excerptMappingKey, rehypeSymbolCitations } from "../../symbols/providers/symbols-remark.mjs";
import { rehypeSymbols } from "../../symbols/providers/symbols-line-identity.mjs";
import { renderBlockRegions } from "./block-render-pool.mjs";
import { findPageRegions } from "./block-page-analysis.mjs";
import { serializeWebUnits, WEB_REGION_SLOT, unsafeWebParents } from "../units/web-unit-serialization.mjs";
import { persistStructuredProse } from "../../document/domain/structured-prose-group.mjs";
import { isGeneratedWebUnit, reusableGeneratedWebChildren } from "../../document/domain/generated-web.mjs";
import { unitTicket } from "../units/unit-reference.mjs";
import { readUnitCompileScope } from "../units/unit-compile-scope.mjs";
import { isPreparedReviewWeb, reviewWebOrigin } from "../../review/review-web-unit.mjs";
import { acceptDocumentRegionWeb, isAcceptedRegionWeb } from "../regions/accepted-region-web.mjs";

const SLOT = WEB_REGION_SLOT;
const parseSkeleton = rehypeRaw({ passThrough: [SLOT] });
const classes = (node) => {
  const c = node.properties?.className ?? node.properties?.class ?? [];
  return Array.isArray(c) ? c : String(c).split(/\s+/u);
};
const unsafe = unsafeWebParents;
const nativeFlowParent = (node) =>
  node.type === "root" ||
  ["section", "blockquote", "li"].includes(node.tagName) ||
  (node.tagName === "div" && classes(node).includes("section-body"));

function sourceBindings(node, namespace) {
  const start = node.position?.start.offset;
  if (start === undefined) return [];
  const bindings = [],
    pending = [node];
  while (pending.length) {
    const current = pending.pop(),
      origin = reviewWebOrigin(current);
    if (origin)
      bindings.push(
        Object.freeze({
          from: origin.start - start,
          to: origin.end - start,
          kind: origin.kind,
          target: documentWebId(origin.id, namespace),
        }),
      );
    for (const child of current.children ?? []) pending.push(child);
  }
  return Object.freeze(bindings);
}

/** The semantic metadata passes have already run. Only independent closed
 * regions are detached. The skeleton retains document-wide container shape. */
export function planDocumentRegions(tree, { hasAuthorHtml = false } = {}) {
  const tasks = [],
    slots = [];
  function visit(parent, unsafeParent = false) {
    for (let i = 0; i < (parent.children?.length ?? 0); i++) {
      const node = parent.children[i];
      const blocked = unsafeParent || unsafe.has(node.tagName);
      // A generated DSL region in a flow-content section has already received its document
      // IDs. Raw generated markup requires a known flow parent. Documents with
      // authored HTML instead supply live roots from full HTML5 acceptance;
      // repair-sensitive ancestors still stay in the skeleton.
      let generatedDsl = false;
      if (
        !hasAuthorHtml &&
        !blocked &&
        (parent.type === "root" ||
          parent.tagName === "section" ||
          (parent.tagName === "div" && classes(parent).includes("section-body"))) &&
        node.type === "raw" &&
        /^<(?:div|figure) class="custom-block(?:\s|")/u.test(node.value)
      ) {
        const ranges = findPageRegions(node.value);
        generatedDsl = ranges?.length === 1 && ranges[0].from === 0 && ranges[0].to === node.value.length;
      }
      const region =
        node.type === "airiUnitReference" ||
        (!unsafeParent && Boolean(unitTicket(node))) ||
        (!hasAuthorHtml &&
          !blocked &&
          nativeFlowParent(parent) &&
          isGeneratedWebUnit(node) &&
          ["div", "figure", "section"].includes(node.tagName)) ||
        (!blocked &&
          isAcceptedRegionWeb(node) &&
          (classes(node).includes("custom-block") ||
            classes(node).includes("source-context") ||
            node.tagName === "pre")) ||
        generatedDsl ||
        (!hasAuthorHtml &&
          !blocked &&
          (parent.type === "root" ||
            parent.tagName === "section" ||
            (parent.tagName === "div" && classes(parent).includes("section-body"))) &&
          isPreparedReviewWeb(node)) ||
        (!hasAuthorHtml &&
          !blocked &&
          (parent.type === "root" ||
            parent.tagName === "section" ||
            (parent.tagName === "div" && classes(parent).includes("section-body"))) &&
          classes(node).includes("custom-block") &&
          reusableGeneratedWebChildren(node) > 0) ||
        (!hasAuthorHtml &&
          !blocked &&
          node.type === "element" &&
          (classes(node).includes("source-context") || node.tagName === "pre"));
      if (region) {
        const ordinal = tasks.length;
        tasks.push({ version: 1, ordinal, node });
        slots.push({ parent, index: i, node });
      } else visit(node, blocked);
    }
  }
  visit(tree);
  return { version: 1, tasks, slots };
}

export async function compileDocumentRegions(tree, file, options = {}) {
  const hasAuthorHtml = Boolean(file.data.readerHasAuthorHtml);
  if (hasAuthorHtml) tree = acceptDocumentRegionWeb(tree, file);
  const plan = planDocumentRegions(tree, { hasAuthorHtml });
  const bindings = file.data.reviewVersion
    ? plan.tasks.map((task) => sourceBindings(task.node, options.webNamespace))
    : [];
  const covered = new Set(plan?.tasks.map((task) => task.node) ?? []);
  const check = [tree];
  while (check.length) {
    const node = check.pop();
    if (covered.has(node)) continue;
    if (node.data?.contextPlan || node.data?.deferredSymbols)
      throw Object.assign(Error("deferred context requires compatible document processing"), {
        code: "BLOCK_COMPATIBILITY",
      });
    check.push(...(node.children ?? []));
  }
  // A Section/prose-only source is still a complete native document. Its
  // accepted literal structure must not depend on having a visual/code unit.
  if (!plan?.tasks.length && !options.semanticIR) return null;
  const started = performance.now();
  for (let i = 0; i < plan.slots.length; i++) {
    const slot = plan.slots[i];
    slot.parent.children[slot.index] = { type: SLOT, ordinal: i, data: { ordinal: i } };
  }
  let skeleton;
  try {
    skeleton = hasAuthorHtml ? tree : parseSkeleton(tree, file);
  } finally {
    if (!hasAuthorHtml) for (const slot of plan.slots) slot.parent.children[slot.index] = slot.node;
  }
  if (file.data.symbols) rehypeSymbolCitations()(skeleton, file);
  rehypeSymbols()(skeleton);
  placeDocumentWebIdentities(skeleton, options.webNamespace, options.webLocation);
  const skeletonMs = performance.now() - started;
  // The native index belongs to demand planning below. Sending its complete
  // document tree with every closed region turns worker transport quadratic.
  const { onPreparedRegions, syntaxIndex: _syntaxIndex, ...workerOptions } = options;
  const proseStarted = performance.now();
  const semanticParts = options.semanticIR
    ? serializeWebUnits(skeleton, {
        structuredProse: Boolean(options.cacheRoot),
        occurrenceAt: file.data.syntaxOccurrenceAt,
      })
    : null;
  const proseProfile = {
    ...(semanticParts && options.cacheRoot
      ? await persistStructuredProse(new ContentStore(options.cacheRoot), semanticParts)
      : {}),
    frontendRegionSkeletonParsed: 1,
    frontendRegionLiteralSerializations: Number(Boolean(semanticParts)),
  };
  if (semanticParts) proseProfile.frontendStructuredProsePrepareMs = performance.now() - proseStarted;
  let semanticPrefixes;
  if (semanticParts && options.semanticPage !== false) {
    const { paletteOf } = await import("../units/web-fragment.mjs");
    semanticPrefixes = [];
    let prefix = [];
    for (const part of semanticParts) {
      if (part.kind === "literal") prefix.push(...paletteOf(part.text));
      else {
        semanticPrefixes[part.ordinal] = prefix;
        prefix = [];
      }
    }
  }
  const citations = file.data.symbols?.citationMap ?? {};
  const { symbols: contextSymbols, ...kernelOptions } = workerOptions;
  const semanticContext = await persistSemanticRegionContext(
    options.cacheRoot,
    contextSymbols,
    citations,
    options.webNamespace,
    options.webLocation,
  );
  const usage = process.memoryUsage();
  const retainedBytes = Math.max(
    256 * 2 ** 20,
    Math.ceil((usage.heapTotal + usage.external + 128 * 2 ** 20) / 2 ** 20) * 2 ** 20,
  );
  const directory = file.data.unitDirectory;
  const inherited = new Map(),
    active = [],
    originalOrdinals = [];
  for (const task of plan.tasks) {
    const ticket = unitTicket(task.node);
    if (task.node.type === "airiUnitReference") {
      if (!directory || !ticket?.inherited) throw Error("unowned unit reference");
      inherited.set(
        task.ordinal,
        directory.inherit(ticket, semanticContext, task.node.position, task.ordinal),
      );
    } else {
      originalOrdinals.push(task.ordinal);
      active.push({
        ...task,
        ordinal: active.length,
        ...(ticket?.invalidatedBody ? { force: true, recoveryBody: ticket.invalidatedBody } : {}),
      });
    }
  }
  if (options.developmentDraft) {
    file.data.unitPlanningEntries = plan.tasks.map((task) => {
      const ticket = unitTicket(task.node);
      return {
        allocations: ticket?.allocations ?? [],
        sourcePosition: task.node.position,
        producer: ticket ? { key: ticket.key, ordinal: ticket.ordinal, context: semanticContext } : undefined,
        symbolContexts: ticket?.symbolContexts ?? ticket?.inherited?.symbolContexts ?? 0,
        entry: ticket?.acceptedIndex === undefined ? null : directory?.accepted[ticket.acceptedIndex],
      };
    });
    if (!semanticParts || !semanticContext) throw Error("development demand requires semantic region IR");
    const source = String(file),
      evidence = documentInput(source, { evidence: file.data.inputEvidence, onWork: options.onWork });
    const draft = await captureRegionDemand({
      store: new ContentStore(options.cacheRoot),
      document: file.path ?? "<input>",
      sourceDigest: readDocumentInput(evidence, source).digest,
      parts: semanticParts,
      active: active.map((task, index) => ({ ...task, originalOrdinal: originalOrdinals[index] })),
      inherited,
      options: { ...options, onWork: (values) => Object.assign(proseProfile, values) },
      semanticContext,
      syntaxIndex: options.syntaxIndex,
      fragment: Boolean(readUnitCompileScope(file)),
      onCaptured:
        directory && options.acceptDemandDirectory
          ? (reference, mapping) => {
              const pending = plan.tasks
                .filter((task) => mapping.has(task.ordinal))
                .map((task) => ({ input: mapping.get(task.ordinal).input, ticket: unitTicket(task.node) }));
              bindDemandProgress(reference, async (input, result, assertDemandCurrent) =>
                options.acceptDemandDirectory(async (assertCurrent) => {
                  directory.assertCurrent = () => {
                    assertCurrent();
                    assertDemandCurrent();
                  };
                  let work = null;
                  for (const item of pending)
                    if (item.input === input)
                      work = await directory.commitProduced(item.ticket, result, semanticContext);
                  return work;
                }),
              );
              bindDemandCompletion(reference, async (results, assertDemandCurrent) =>
                options.acceptDemandDirectory(async (assertCurrent) => {
                  directory.assertCurrent = () => {
                    assertCurrent();
                    assertDemandCurrent();
                  };
                  const before = directory.accepted.slice();
                  try {
                    for (const item of pending)
                      await directory.record(item.ticket, results.get(item.input).result, semanticContext);
                    if (!readUnitCompileScope(file)) await directory.commit();
                  } catch (error) {
                    directory.accepted = before;
                    throw error;
                  }
                }),
              );
            }
          : undefined,
    });
    if (file.data.symbols)
      for (const result of inherited.values()) Object.assign(file.data.symbols.outputs, result.symbolOutputs);
    return {
      tree: skeleton,
      draft,
      results: [...inherited.values()],
      scheduledTasks: 0,
      skeletonMs,
      proseProfile: { ...proseProfile, frontendDeferredRegions: active.length },
      totalMs: performance.now() - started,
    };
  }
  const activeOrdinals = new Map(originalOrdinals.map((ordinal, index) => [ordinal, index]));
  const streamParts =
    semanticParts && [...inherited.values()].every((result) => result.semanticPage)
      ? semanticParts.map((part) =>
          part.kind !== "slot"
            ? part
            : inherited.has(part.ordinal)
              ? {
                  kind: "ready",
                  block: inherited.get(part.ordinal).block,
                  semanticPage: inherited.get(part.ordinal).semanticPage,
                  analysisKey: options.analysisKey,
                }
              : { ...part, ordinal: activeOrdinals.get(part.ordinal) },
        )
      : null;
  const prefixes = [];
  if (semanticPrefixes) {
    let prefix = [];
    for (const part of semanticParts) {
      if (part.kind === "literal") continue; // Already summarized by semanticPrefixes.
      prefix.push(...semanticPrefixes[part.ordinal]);
      if (inherited.has(part.ordinal)) prefix.push(...inherited.get(part.ordinal).block.palette);
      else {
        prefixes.push(prefix);
        prefix = [];
      }
    }
  }
  const computed = await renderBlockRegions(active, {
    ...kernelOptions,
    // Workers in this batch run the same frozen mapping implementation. Its
    // compiler closure belongs to the batch, not to each worker's first unit.
    ...(active.length && contextSymbols && file.data.symbols?.contexts
      ? { excerptKey: await excerptMappingKey() }
      : {}),
    semanticPrefixes: semanticPrefixes ? prefixes : undefined,
    semanticParts: streamParts,
    retainedBytes,
    ...(semanticContext ? { semanticContext } : { symbols: contextSymbols, citations }),
  });
  let cursor = 0;
  const results = plan.tasks.map((task) => {
    if (inherited.has(task.ordinal)) return inherited.get(task.ordinal);
    const result = { ...computed[cursor++], ordinal: task.ordinal };
    return result;
  });
  for (const name of [
    "freshRawHandoffs",
    "freshRawReadsAvoided",
    "freshRawReadBytesAvoided",
    "freshRawPutsAvoided",
    "freshRawPutBytesAvoided",
  ])
    proseProfile["frontend" + name[0].toUpperCase() + name.slice(1)] = results.reduce(
      (sum, result) => sum + (result.timings?.[name] ?? 0),
      0,
    );
  if (directory)
    await directory.recordMany(
      plan.tasks
        .filter((task) => !inherited.has(task.ordinal))
        .map((task) => ({
          ticket: unitTicket(task.node),
          result: results[task.ordinal],
          context: semanticContext,
        })),
    );
  if (file.data.symbols)
    for (const result of results) Object.assign(file.data.symbols.outputs, result.symbolOutputs);
  if (options.semanticIR) {
    const parts = semanticParts.map((part) =>
      part.kind !== "slot"
        ? part
        : bindings[part.ordinal]?.length
          ? { ...results[part.ordinal].block, sourceBindings: bindings[part.ordinal] }
          : results[part.ordinal].block,
    );
    if (parts.some((part) => !part)) throw Error("invalid semantic document plan");
    onPreparedRegions?.(
      results
        .filter((result) => result.semanticPage)
        .map((result) => [result.block.body, result.semanticPage]),
    );
    return {
      tree: skeleton,
      plan: { version: 2, parts },
      results,
      scheduledTasks: active.length,
      skeletonMs,
      proseProfile,
      totalMs: performance.now() - started,
    };
  }
  const seen = new Set(),
    stack = [skeleton];
  while (stack.length) {
    const parent = stack.pop();
    for (let i = 0; i < (parent.children?.length ?? 0); i++) {
      const node = parent.children[i];
      if (node.type === SLOT) {
        const ordinal = node.ordinal ?? node.data?.ordinal;
        if (!results[ordinal] || seen.has(ordinal)) throw Error("invalid normalized block slot");
        seen.add(ordinal);
        parent.children[i] = { type: "raw", value: results[ordinal].html, data: { compiledRegion: ordinal } };
      } else stack.push(node);
    }
  }
  if (seen.size !== results.length) throw Error("HTML normalization lost a block region");
  return { tree: skeleton, results, skeletonMs, totalMs: performance.now() - started };
}
