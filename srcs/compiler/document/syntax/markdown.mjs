import {
  captureDocumentInlineAppInputs,
  prepareInlineAppArtifacts,
} from "../domain/inline-app-artifacts.mjs";
/** Shared front end. Filesystem/config policy stays at the caller boundary. */
import { visitSyntaxNodes } from "./syntax-observation.mjs";
import { lowerReaderMetadata } from "../../../plugins/markdown/remark-doc-cleanup.mjs";
import {
  persistSemanticRegionContext,
  regionSymbolInputs,
} from "../../semantic/article/semantic-region-context.mjs";
import { unified } from "unified";
import { prepareCompileRequest } from "../../execution/compile-request.mjs";
import { captureDocumentImageInputs } from "../../renderer/assets/compile-images.mjs";
import { checkCapturedExampleBindings, hasDocumentExampleBindings } from "../domain/example-bindings.mjs";
import {
  resolveSourceMetadata,
  sourceBindingAt,
  hasSourceBindings,
} from "../../source/metadata/source-metadata-model.mjs";
import { scanSourceCitations } from "../../source/bindings/source-citations.mjs";
import { VFile } from "vfile";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkRehype from "remark-rehype";
import { defaultHandlers } from "mdast-util-to-hast";
import rehypeReaderRaw from "../../reader/proofs/reader-raw.mjs";
import { markRegionWeb } from "../../article/regions/accepted-region-web.mjs";
import { markGeneratedWebUnit } from "../domain/generated-web.mjs";
import { materializeContextWeb } from "../../../plugins/sections/context.mjs";
import { lowerMarkdownTable } from "../../../plugins/figures/structure/matrix-render.mjs";
import { documentWebId, placeDocumentWebIdentities } from "../input/document-identity-placement.mjs";
import { bindAuthorFenceInventory } from "../../../plugins/sections/custom-block-validation.mjs";
import rehypeStringify from "rehype-stringify";
import {
  readerRemarkPlugins,
  readerRehypePlugins,
} from "../../../scripts/markdown/markdown-pipeline-core.mjs";
import { readerFootnotes } from "../../../plugins/markdown/reader-footnotes.mjs";
import { rehypeHeadingIds } from "../../../plugins/markdown/rehype-heading-ids.mjs";
import { fenceLanguageIssue } from "../../../scripts/markdown/fence-contract.mjs";
import { randomUUID } from "node:crypto";
import { transferUnitTicket } from "../../article/units/unit-reference.mjs";
import { markdownUnitKinds } from "./markdown-unit-contract.mjs";
import { nativeMarkdownList } from "./markdown-list-view.mjs";
import {
  captureSemanticContributions,
  hasNativeSemanticContributions,
} from "../../semantic/article/semantic-contributions.mjs";
import { readUnitCompileScope } from "../../article/units/unit-compile-scope.mjs";
import { isLocallyEditablePlainParagraph, nativeSyntaxIndex, syntaxRangeLookup } from "./markdown-syntax.mjs";
import {
  createDocumentSyntax,
  readSelectedDocumentSyntax,
  takeDocumentSyntax,
  lowerReviewMetadata,
} from "./document-syntax.mjs";
// Initialize symbol plugins before renderer probes.
const symbolPlugins = await import("../../symbols/providers/symbols-remark.mjs");

function captureCompleteContributions(result, options) {
  const document = result.semanticDocument,
    index = nativeSyntaxIndex(options.syntax);
  if (!document || hasNativeSemanticContributions(document) || !index) return result;
  // Local frontend eligibility is narrower than complete source delivery:
  // author HTML/text and other cross-unit constructs still receive the normal
  // whole-source lowering before their real syntax occurrences are captured.
  return {
    ...result,
    semanticDocument: captureSemanticContributions(document, index, options.onWork),
  };
}

function stringifyWithBlockSpans(processor, tree, input, syntax) {
  const byRange = new Map(
    syntax.identities.blocks
      .filter((block) => block.kind === "paragraph" && isLocallyEditablePlainParagraph(block.text))
      .map((block) => [`${block.start}:${block.end}`, block.identity]),
  );
  if (!byRange.size) return { html: processor.stringify(tree, input), spans: Object.create(null) };
  const nonce = randomUUID();
  const prefix = `<!--airi-block-span:${nonce}:`;
  const records = [];
  const restored = [];
  const seen = new Set();
  const stack = [tree];
  while (stack.length) {
    const parent = stack.pop();
    const children = parent.children;
    if (!Array.isArray(children)) continue;
    let next = null;
    for (const [index, child] of children.entries()) {
      const start = child.position?.start?.offset;
      const end = child.position?.end?.offset;
      const range = Number.isSafeInteger(start) && Number.isSafeInteger(end) ? `${start}:${end}` : null;
      const identity = child.type === "element" && child.tagName === "p" ? byRange.get(range) : undefined;
      if (identity && !seen.has(identity)) {
        seen.add(identity);
        next ??= children.slice(0, index);
        const ordinal = records.length;
        records.push({
          identity,
          sourceStart: child.position.start.offset,
          sourceEnd: child.position.end.offset,
        });
        next.push({ type: "raw", value: `${prefix}${ordinal}:start-->` }, child);
        next.push({ type: "raw", value: `${prefix}${ordinal}:end-->` });
      } else if (next) next.push(child);
      if (child.children) stack.push(child);
    }
    if (next) {
      restored.push([parent, children]);
      parent.children = next;
    }
  }
  if (!records.length) return { html: processor.stringify(tree, input), spans: Object.create(null) };
  let marked;
  let markerError;
  try {
    marked = processor.stringify(tree, input);
  } catch (error) {
    markerError = error;
  } finally {
    for (const [parent, children] of restored) parent.children = children;
  }
  if (markerError) return { html: processor.stringify(tree, input), spans: null };
  const pattern = new RegExp(`<!--airi-block-span:${nonce}:([0-9]+):(start|end)-->`, "g");
  const parts = [];
  const spans = Object.create(null);
  let cursor = 0;
  let length = 0;
  let count = 0;
  let safe = true;
  for (const match of marked.matchAll(pattern)) {
    const ordinal = Number(match[1]);
    const record = records[ordinal];
    if (!record) {
      safe = false;
      break;
    }
    const segment = marked.slice(cursor, match.index);
    parts.push(segment);
    length += segment.length;
    cursor = match.index + match[0].length;
    const span = (spans[record.identity] ??= {
      start: -1,
      end: -1,
      sourceStart: record.sourceStart,
      sourceEnd: record.sourceEnd,
    });
    if (match[2] === "start" && span.start === -1) span.start = length;
    else if (match[2] === "end" && span.start >= 0 && span.end === -1) span.end = length;
    else safe = false;
    count++;
  }
  parts.push(marked.slice(cursor));
  if (
    !safe ||
    count !== records.length * 2 ||
    Object.keys(spans).length !== records.length ||
    Object.values(spans).some((span) => span.start < 0 || span.end <= span.start)
  )
    return { html: processor.stringify(tree, input), spans: null };
  return { html: parts.join(""), spans };
}

export async function compileMarkdown(md, options = {}) {
  options = captureDocumentInlineAppInputs(md, captureDocumentImageInputs(md, options));
  const request = await prepareCompileRequest(md, options, { symbolsSupported: Boolean(symbolPlugins) });
  md = request.source;
  options = {
    ...request.options,
    sourcePath: request.environment.request.document,
    domainRuntime: request.runtime,
  };
  request.environment.assertCurrent();
  const inlineAppArtifacts = prepareInlineAppArtifacts(options.inlineAppInputs);
  options = { ...options, inlineAppArtifacts };
  options.syntaxInput ??= createDocumentSyntax(md, options);
  if (options.exampleAssets !== undefined || hasDocumentExampleBindings(md, options.syntaxInput)) {
    request.environment.requireCapability("exampleAssets");
    const failures = await checkCapturedExampleBindings(md, options);
    if (failures.length)
      throw Error(
        failures.map((item) => options.sourcePath + ":" + item.line + ": " + item.message).join("\n"),
      );
  }
  const resolveSources = () =>
    resolveSourceMetadata(md, options.sourceMetadata, {
      tree: readSelectedDocumentSyntax(options.syntaxInput, md, ["code", "heading"]),
      allowUnverified: true,
      onWork: options.onWork,
    });
  const sourcePlan =
    options.sourcePlan?.source === md
      ? options.sourcePlan
      : (options.documentUnitState?.resolveSources(
          options.syntax,
          options.sourceMetadata,
          resolveSources,
          options.onWork,
        ) ?? resolveSources());
  options = { ...options, sourcePlan, sourceMetadata: options.sourceMetadata };
  let unitRequest = await options.documentUnitState?.begin(options.syntax, request.environment, options);
  const retainedCitations =
    options.symbols && options.documentUnitState?.retainedCitations(unitRequest, sourcePlan);
  const job = retainedCitations
    ? { result: Promise.resolve(retainedCitations), close: async () => {} }
    : options.blockRegions && options.symbols
      ? (await import("../../source/bindings/citation-preparation.mjs")).startCitationPreparation(
          sourcePlan ? [...sourcePlan.sourceChunks()] : [md],
          options.symbols,
          options.sourcePath,
        )
      : null;
  try {
    let result, unitEntries, unitDirectory, unitPlanning;
    if (job) options.onWork?.({ frontendCitationWorkerStarted: Number(!retainedCitations) });
    if (job && unitRequest?.scope) options.documentUnitState.captureCitations(unitRequest, await job.result);
    if (
      unitRequest?.scope &&
      job &&
      !options.documentUnitState.citationFactsUnchanged(unitRequest, await job.result)
    ) {
      // Decide global invalidation before local producers can publish directory
      // checkpoints. A rejected partial attempt must not seed the full retry.
      options.onWork?.({ frontendPlanExpanded: 1, frontendPlanCitationChanged: 1 });
      unitRequest = { ...unitRequest, scope: null };
    }
    const observeUnits = (entries, directory, planning) => {
      unitEntries = entries;
      unitDirectory = directory;
      unitPlanning = planning;
    };
    const unitPlanIdentity = unitRequest
      ? { generation: unitRequest.generation, dependencies: unitRequest.dependencies }
      : null;
    if (unitRequest?.scope) {
      const scope = readUnitCompileScope({ data: { unitCompileScope: unitRequest.scope } });
      try {
        const scoped = await compileMarkdownInternal(md, {
          ...options,
          syntaxInput:
            scope.syntaxInput ??
            createDocumentSyntax(md, {
              syntax: options.syntax,
              range: [scope.from, scope.to],
              definitions: scope.definitions,
            }),
          unitCompileScope: unitRequest.scope,
          unitPlanIdentity,
          onUnitCompilation: observeUnits,
          citationPreparation: job?.result,
          assertCurrentInput: () => request.environment.assertCurrent(),
        });
        const combined = await options.documentUnitState.capture(
          unitRequest,
          scoped,
          unitEntries,
          unitPlanning,
        );
        if (combined) {
          request.environment.assertCurrent();
          await options.documentUnitState.persist(unitRequest, unitDirectory);
          options.onWork?.({ frontendPlanScopedUnits: scope.to - scope.from, frontendPlanExpanded: 0 });
          return combined;
        }
      } catch (error) {
        if (!["UNIT_DIRECTORY_COMPATIBILITY", "BLOCK_COMPATIBILITY"].includes(error.code)) throw error;
      }
      options.onWork?.({ frontendPlanExpanded: 1 });
    }
    try {
      result = await compileMarkdownInternal(md, {
        ...options,
        citationPreparation: job?.result,
        onUnitCompilation: observeUnits,
        unitPlanIdentity,
        assertCurrentInput: () => request.environment.assertCurrent(),
      });
    } catch (error) {
      if (error.code !== "UNIT_DIRECTORY_COMPATIBILITY") throw error;
      options.onWork?.({ unitDirectoryCompatibilityFallback: 1 });
      result = await compileMarkdownInternal(md, {
        ...options,
        citationPreparation: job?.result,
        syntaxInput: null,
        blockRegions: { ...options.blockRegions, unitDirectoryKey: null },
        assertCurrentInput: () => request.environment.assertCurrent(),
      });
    }
    request.environment.assertCurrent();
    if (unitRequest) {
      if (job) options.documentUnitState.captureCitations(unitRequest, await job.result);
      result =
        (await options.documentUnitState.capture(
          { ...unitRequest, scope: null },
          result,
          unitEntries,
          unitPlanning,
        )) ?? result;
      await options.documentUnitState.persist(unitRequest, unitDirectory);
    }
    return captureCompleteContributions(result, options);
  } catch (error) {
    if (error.code !== "BLOCK_COMPATIBILITY") throw error;
    options.onWork?.({ frontendBlockCompatibilityFallback: 1 });
    const result = await compileMarkdownInternal(md, {
      ...options,
      blockRegions: null,
      citationPreparation: null,
      syntaxInput: null,
    });
    request.environment.assertCurrent();
    return captureCompleteContributions(result, options);
  } finally {
    await job?.close();
  }
}

async function compileMarkdownInternal(
  md,
  {
    sourcePath,
    unitCompileScope = null,
    unitPlanIdentity = null,
    onUnitCompilation,
    inlineAppArtifacts,
    reviewManifest,
    reviewModels,
    reviewVersion = false,
    syntaxInput,
    inputEvidence,
    revision = {},
    images = {},
    blockCache,
    blockPool,
    syntax,
    fencePolicy,
    onWork,
    profilePlugins = false,
    fastContextRaw = false,
    webNamespace = null,
    webLocation = null,
    onBlockSpans = null,
    blockRegions = null,
    citationPreparation = null,
    symbols = null,
    domainStore,
    webStore,
    domainRuntime,
    onDomainRecords,
    onQuery,
    onPass,
    onWebTree,
    signal,
    assertCurrentInput,
    sourcePlan,
    sourceProofUnverified = [],
  },
) {
  let checkpoint = performance.now();
  const timings = {};
  const mark = (name) => {
    const now = performance.now();
    timings[name] = now - checkpoint;
    checkpoint = now;
  };
  if (symbols && !symbolPlugins) throw Error("workspace symbols are unavailable in the isolated frontend");
  const processor = unified().use(remarkParse).use(remarkGfm);
  const register = (entry, stage, index) => {
    const [plugin, ...args] = Array.isArray(entry) ? entry : [entry];
    if (!profilePlugins) return processor.use(plugin, ...args);
    const name = `frontendPlugin${stage}${index}_${plugin.name || "anonymous"}Ms`;
    const timed = function (...options) {
      const transformer = plugin.apply(this, options);
      if (typeof transformer !== "function") return transformer;
      return function (...inputs) {
        const started = performance.now();
        const record = () => {
          timings[name] = (timings[name] ?? 0) + performance.now() - started;
        };
        try {
          const result = transformer.apply(this, inputs);
          if (result && typeof result.then === "function")
            return result.then(
              (value) => {
                record();
                return value;
              },
              (error) => {
                record();
                throw error;
              },
            );
          record();
          return result;
        } catch (error) {
          record();
          throw error;
        }
      };
    };
    return processor.use(timed, ...args);
  };
  if (reviewManifest) processor.data("reviewManifest", reviewManifest);
  if (reviewModels) processor.data("reviewModels", reviewModels);
  // Region eligibility belongs to the lowered author syntax. Cleanup may
  // turn technical tags into literal text; those tags must not disable native
  // Context preparation and the ordinary unit directory for the whole source.
  const prepareNativeUnits = () => async (tree, file) => {
    file.data.readerHasAuthorHtml = false;
    visitSyntaxNodes(tree, "html", () => {
      file.data.readerHasAuthorHtml = true;
    });
    file.data.deferContextProse = Boolean(blockRegions && !file.data.readerHasAuthorHtml);
    file.data.deferSymbolsToRegions = file.data.deferContextProse;
    if (
      !file.data.readerHasAuthorHtml &&
      !reviewManifest &&
      !onDomainRecords &&
      blockRegions?.semanticIR &&
      blockRegions.unitDirectoryKey
    ) {
      const { UnitDirectory } = await import("../../article/catalog/unit-directory-access.mjs");
      const preparedCitations = citationPreparation ? await citationPreparation : null;
      const expectedContext =
        !symbols || preparedCitations
          ? await persistSemanticRegionContext(
              blockRegions.cacheRoot,
              symbols,
              preparedCitations?.citationMap ?? {},
              webNamespace,
              webLocation,
            )
          : undefined;
      file.data.unitDirectory = await UnitDirectory.open({
        expectedContext,
        cacheRoot: blockRegions.cacheRoot,
        document: sourcePath,
        implementation: blockRegions.unitDirectoryKey,
        analysisKey: blockRegions.analysisKey,
        dependencies: {
          code: blockRegions.codeKey ?? null,
          region: blockRegions.regionKey ?? null,
          revision,
          symbols: regionSymbolInputs(symbols),
          ...(webNamespace == null ? {} : { webNamespace }),
          ...(webLocation == null ? {} : { webLocation }),
        },
        force: blockRegions.force,
        signal,
        assertCurrent: assertCurrentInput,
        deferredProof: Boolean(blockRegions.developmentDraft),
        invalidatedBodies: blockRegions.invalidatedBodies,
        unitPlanIdentity,
      });
    }
  };
  const mediaPayloads = Object.create(null);
  readerRemarkPlugins({
    images: {
      ...images,
      onMedia: (name, bytes) => {
        mediaPayloads[name] = bytes;
      },
    },
    nativePlanning: prepareNativeUnits,
    domain: {
      inlineAppArtifacts,
      now: () => performance.now(),
      store: domainStore,
      webStore,
      runtime: domainRuntime,
      syntax,
      signal,
      onQuery,
      onPass,
      onRecords: onDomainRecords,
      onWork: (values) => Object.assign(timings, values),
    },
  }).forEach((plugin, index) => register(plugin, "Remark", index));
  if (symbols) register([symbolPlugins.remarkSymbols, symbols], "Remark", "Symbols");
  register(
    [
      remarkRehype,
      {
        allowDangerousHtml: true,
        ...readerFootnotes,
        handlers: {
          table: lowerMarkdownTable,
          ...Object.fromEntries(
            markdownUnitKinds
              .filter((kind) => kind !== "paragraph")
              .map((kind) => [
                kind,
                (state, node) => {
                  const value = defaultHandlers[kind](state, node);
                  transferUnitTicket(node, value);
                  return kind === "list" ? nativeMarkdownList(value, node) : value;
                },
              ]),
          ),
          code(state, node) {
            const value = defaultHandlers.code(state, node);
            transferUnitTicket(node, value);
            // Shiki consumes code.data.meta after HTML5 acceptance. This is
            // lowering metadata, not a rendered attribute or author identity.
            for (const child of value.children ?? []) markRegionWeb(child);
            return markRegionWeb(value);
          },
          contextPresentation(state, node) {
            const plan = node.data.contextPlan;
            if (node.data.deferred) return { type: "raw", value: "", data: { contextPlan: plan } };
            return materializeContextWeb(plan).map(markGeneratedWebUnit);
          },
          paragraph(state, node) {
            const result = { type: "element", tagName: "p", properties: {}, children: state.all(node) };
            const start = node.position?.start;
            // Markdown removes up to three leading ASCII spaces. Retain their
            // visual width separately from the searchable paragraph text.
            const prefix =
              start?.offset === undefined ? "" : md.slice(start.offset - start.column + 1, start.offset);
            if (/^[\u00a0\u2000-\u200a\u202f\u3000]/u.test(result.children[0]?.value ?? ""))
              result.properties.dataProseIndent = "visible";
            else if (/^ {1,3}$/u.test(prefix)) result.properties.dataProseIndent = prefix.length;
            state.patch(node, result);
            const value = state.applyData(node, result);
            transferUnitTicket(node, value);
            return value;
          },
          compiledUnitReference(state, node) {
            const result = { type: "airiUnitReference" };
            state.patch(node, result);
            transferUnitTicket(node, result);
            return result;
          },
          compiledWebUnit(state, node) {
            const result = node.data.web;
            state.patch(node, result);
            transferUnitTicket(node, result);
            return markGeneratedWebUnit(result);
          },
          readerDetails(state, node) {
            const result = { type: "element", tagName: "div", children: state.all(node), properties: {} };
            state.patch(node, result);
            return markGeneratedWebUnit(state.applyData(node, result));
          },
          ...(blockRegions
            ? {
                sourceContext(state, node) {
                  const result = {
                    type: "element",
                    tagName: "div",
                    properties: {},
                    children: state.all(node),
                  };
                  state.patch(node, result);
                  const value = state.applyData(node, result);
                  transferUnitTicket(node, value);
                  if (node.data?.deferredSymbols)
                    value.data = { ...value.data, deferredSymbols: node.data.deferredSymbols };
                  return markRegionWeb(value);
                },
                html(state, node) {
                  const result = { type: "raw", value: node.value };
                  state.patch(node, result);
                  const value = state.applyData(node, result);
                  if (node.data?.contextPlan)
                    value.data = { ...value.data, contextPlan: node.data.contextPlan };
                  return value;
                },
              }
            : {}),
        },
      },
    ],
    "Core",
    0,
  );
  const rehypePlugins = readerRehypePlugins(rehypeHeadingIds, { blockCache, blockPool });
  if (blockRegions) {
    rehypePlugins.slice(0, -1).forEach((plugin, index) => register(plugin, "Rehype", index));
    register(
      () => async (tree, file) => {
        const compiled = await (
          await import("../../article/blocks/block-document.mjs")
        ).compileDocumentRegions(tree, file, {
          ...blockRegions,
          symbols,
          webNamespace,
          webLocation,
          syntaxIndex: nativeSyntaxIndex(syntax),
        });
        if (compiled) {
          if (compiled.plan) file.data.semanticDocument = compiled.plan;
          if (compiled.draft) file.data.draftDocument = compiled.draft;
          file.data.regionProfile = {
            ...compiled.proseProfile,
            frontendRegionTasks: compiled.scheduledTasks ?? compiled.results.length,
            frontendRegionMs: compiled.totalMs,
            frontendRegionSkeletonMs: compiled.skeletonMs,
            frontendRegionHighlighted: compiled.results.reduce((n, r) => n + r.highlighted, 0),
            frontendRegionHighlightComputeMs: compiled.results.reduce(
              (n, r) => n + (r.timings?.highlightComputeMs ?? 0),
              0,
            ),
            frontendRegionReused: compiled.results.reduce((n, r) => n + r.reused, 0),
            frontendRegionHtmlReused: compiled.results.reduce((n, r) => n + (r.regionReused ?? 0), 0),
            frontendRegionHtmlBuilt: compiled.results.reduce((n, r) => n + (r.regionBuilt ?? 0), 0),
          };
          return compiled.tree;
        }
        file.data.regionProfile = { frontendRegionFallback: 1 };
        const legacy = unified()
          .use([rehypePlugins.at(-1)])
          .use(rehypeReaderRaw);
        if (symbols) legacy.use(symbolPlugins.rehypeSymbolCitations).use(symbolPlugins.rehypeSymbols);
        return placeDocumentWebIdentities(await legacy.run(tree, file), webNamespace, webLocation);
      },
      "Rehype",
      "BlockRegions",
    );
  } else {
    rehypePlugins.forEach((plugin, index) => register(plugin, "Rehype", index));
    register(rehypeReaderRaw, "Core", 1);
    if (symbols) {
      register(symbolPlugins.rehypeSymbolCitations, "Rehype", "SymbolCitations");
      register(symbolPlugins.rehypeSymbols, "Rehype", "Symbols");
    }
    register(
      () => (tree) => placeDocumentWebIdentities(tree, webNamespace, webLocation),
      "Core",
      "WebPlacement",
    );
  }
  processor.use(rehypeStringify, { allowDangerousHtml: true });
  const input = new VFile({ path: sourcePath, value: md });
  input.data.inputEvidence = inputEvidence;
  input.data.reviewVersion = reviewVersion;
  input.data.webNamespace = webNamespace;
  input.data.sourceProofUnverified = sourceProofUnverified;
  input.data.unitCompileScope = unitCompileScope;
  input.data.syntaxOccurrenceAt = syntax ? syntaxRangeLookup(syntax) : null;
  input.data.citationPreparation = citationPreparation;
  if (symbols && sourcePlan && !citationPreparation)
    input.data.sourceCitations = scanSourceCitations(sourcePlan.sourceChunks());
  if (profilePlugins) {
    input.data.profileReaderRaw = true;
  }
  if (fastContextRaw) input.data.fastContextRaw = true;
  mark("frontendProcessorSetupMs");
  const parsed = takeDocumentSyntax(syntaxInput ?? createDocumentSyntax(md, { syntax }), md);
  mark("frontendParseMs");
  // The admitted manifest owns its comment. Emit the requested version range
  // before removing ordinary notes and classifying the remaining author HTML.
  lowerReviewMetadata(parsed, reviewManifest, { showVersion: reviewVersion });
  lowerReaderMetadata(parsed);
  input.data.readerHasAuthorHtml = false;
  visitSyntaxNodes(parsed, ["html", ...(hasSourceBindings(sourcePlan) ? ["code"] : [])], (node) => {
    const binding =
      node.type === "code" &&
      node.lang === "context" &&
      sourceBindingAt(sourcePlan, node.position?.start.offset);
    if (binding) node.data = { ...node.data, sourceBinding: binding };
    if (node.type === "html") input.data.readerHasAuthorHtml = true;
  });

  try {
    input.data.contextWeb = true;
    input.data.deferContextProse = Boolean(blockRegions && !input.data.readerHasAuthorHtml);
    input.data.deferSymbolsToRegions = input.data.deferContextProse;
    const authorFences = bindAuthorFenceInventory(input, md, parsed, (values) =>
      Object.assign(timings, values),
    );
    if (fencePolicy)
      for (const fence of authorFences) {
        const issue = fenceLanguageIssue(fence, fencePolicy);
        if (issue && issue.severity !== "warning")
          throw Error(`${sourcePath ?? "<input>"}:${fence.line}: ${issue.detail}`);
        if (issue) input.message(issue.detail, { line: fence.line, column: 1 }, "fence:" + issue.kind);
      }
    mark("frontendChecksMs");
    const tree = await processor.run(parsed, input);
    mark("frontendTransformMs");
    if (input.data.semanticDocument || input.data.draftDocument) input.value = "";
    else if (
      onBlockSpans &&
      !input.data.readerHasAuthorHtml &&
      syntax?.identities?.blocks &&
      tree.type === "root"
    ) {
      const { html, spans } = stringifyWithBlockSpans(processor, tree, input, syntax);
      input.value = html;
      onBlockSpans(spans);
      timings.frontendBlockSpanCount = spans ? Object.keys(spans).length : 0;
      timings.frontendBlockSpanFallbacks = Number(spans === null);
    } else input.value = processor.stringify(tree, input);
    mark("frontendStringifyMs");
    if (onWebTree)
      await onWebTree(tree, {
        html: String(input),
        hasAuthorHtml: input.data.readerHasAuthorHtml,
        semanticDocument: input.data.semanticDocument ?? null,
      });
    const file = input;
    if (!file.data.draftDocument && !readUnitCompileScope(file)) await file.data.unitDirectory?.commit();
    else file.data.unitDirectory?.finishRead({ complete: false });
    onWork?.({
      ...file.data.unitDirectory?.work,
      ...timings,
      ...file.data.readerRawProfile,
      ...file.data.regionProfile,
      ...file.data.citationPreparationProfile,
      frontendRawCodeBlocksReused: file.data.readerRawReusedCodeBlocks ?? 0,
      frontendRawTokenNodesReused: file.data.readerRawReusedTokenNodes ?? 0,
      frontendRawContextBlocksReused: file.data.readerRawReusedContextBlocks ?? 0,
      frontendRawWebUnitsReused: file.data.readerRawReusedWebUnits ?? 0,
      frontendRawWebNodesReused: file.data.readerRawReusedWebNodes ?? 0,
    });
    onUnitCompilation?.(
      file.data.unitDirectory?.accepted ?? [],
      file.data.unitDirectory,
      file.data.unitPlanningEntries,
    );
    return {
      ...(file.data.draftDocument
        ? { draftDocument: file.data.draftDocument }
        : file.data.semanticDocument
          ? { semanticDocument: file.data.semanticDocument }
          : { html: String(file) }),
      inlineAppPayloads: inlineAppArtifacts?.payloads ?? {},
      ...(Object.keys(mediaPayloads).length ? { mediaPayloads } : {}),
      headings:
        webNamespace == null
          ? (file.data.astro?.headings ?? [])
          : (file.data.astro?.headings ?? []).map((heading) => ({
              ...heading,
              slug: documentWebId(heading.slug, webNamespace),
              ...(heading.parent ? { parent: documentWebId(heading.parent, webNamespace) } : {}),
            })),
      documentPlan: file.data.documentPlan,
      sections:
        webNamespace == null
          ? (file.data.structuredSections ?? [])
          : (file.data.structuredSections ?? []).map(([id, section]) => [
              documentWebId(id, webNamespace),
              { ...section, id: documentWebId(section.id, webNamespace) },
            ]),
      ...(symbols ? { symbols: file.data.symbols } : {}),
    };
  } finally {
    input.data.unitDirectory?.finishRead({ complete: false });
  }
}
