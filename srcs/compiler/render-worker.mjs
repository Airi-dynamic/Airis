import * as capturedHostInputs from "./document/input/document-host-inputs.mjs";
import { hydrateSourceTask } from "./source/metadata/source-metadata-reference.mjs";
import { createSourceProofMetadataReader } from "./source/verification/source-proof-metadata-reader.mjs";
import { documentQualityForTask, neutralDocumentQuality } from "./authoring/document-quality.mjs";
import {
  rememberDocumentImageEvidence,
  rememberDocumentFrontendEvidence,
} from "./document/input/document-dependency-evidence.mjs";
import {
  documentSyntaxDialects,
  documentImplementationEvidence,
  documentFrontendImplementation,
} from "./document/input/document-implementation-dependencies.mjs";
import { documentCacheParameters, documentTaskLocation } from "./document/document-task-location.mjs";
import { withTask, currentObservation } from "../platform/task-progress.mjs";
import { COMMENT_RULE_VERSION } from "../scripts/authoring/comments/code-annotations.mjs";
import { validCommentGate } from "./authoring/comments/comment-gate-contract.mjs";
import { verifySavedDocumentEdit } from "./document/input/document-edits.mjs";
import { pathToFileURL } from "node:url";
import { bindDocumentAlgorithms, documentTaskOptions } from "./document/document-task-options.mjs";
import { finishWithCleanup } from "./execution/diagnostics.mjs";
import { readFile } from "node:fs/promises";
import { digest, canonical, keyOf } from "./storage/content-identity.mjs";
import { CompilerSession } from "./storage/store.mjs";
import { coordinatedNode } from "./execution/workers/artifact-worker.mjs";
import { renderDocumentPage, primeDocumentPage } from "./document/page/document-page-driver.mjs";
import { contentPageTransport } from "./content/content-page-product.mjs";
import { serveArtifactTasks } from "./execution/workers/artifact-pool.mjs";
import { cachedDocument } from "./document/input/document-cache.mjs";
import { HighlightPool, sharedHighlightPool } from "./renderer/code/highlight-pool.mjs";
import { currentTaskResources } from "./execution/resources/task-resources.mjs";
import { searchBlockDeltaCompact, searchBlockDeltaNative } from "./search/index/search-block-delta.mjs";
import { restoredSearchDelta } from "./search/index/restored-search-delta.mjs";
import { syntaxSessionStore } from "./document/syntax/syntax-session-store.mjs";
import { documentInput } from "./document/input/document-input.mjs";
import { WorkerSourceInputs } from "./execution/workers/worker-source-input.mjs";
import { withPreparedRegionMemoScope } from "./article/regions/prepared-region-memo-store.mjs";
import { withStoredLogicalRangeReadScope } from "./logical/storage/logical-range-store.mjs";
import { setTimeout as delay } from "node:timers/promises";

// React is external to the renderer kit and selects its build from NODE_ENV
// when the kit first loads it. The development build renders the same markup
// several times slower and only adds warnings.
process.env.NODE_ENV ??= "production";

let syntaxCache, syntaxCacheConfig;
let sourceMetadataOwner;
const documentUnitStates = new Map();
const sourceInputs = new WorkerSourceInputs();
let searchProjectionEntry;
const pageState = { primedSemanticArticle: null };

// Identity reconciliation has nested numeric counters, not a numeric value.
// Flatten before aggregation: adding its object used to produce [object Object]
// strings in the public benchmark receipt and lose the actual work counts.
function copySyntaxCounters(target, counters, prefix = "syntaxCache") {
  for (const [name, value] of Object.entries(counters)) {
    const key = prefix + name[0].toUpperCase() + name.slice(1);
    if (name === "identity" && value && typeof value === "object") copySyntaxCounters(target, value, key);
    else if (typeof value === "number" && Number.isFinite(value)) target[key] = value;
    else throw Error("invalid syntax work counter: " + key);
  }
}

const renderTask = async (data, port, admittedSyntax) =>
  withPreparedRegionMemoScope(() =>
    withTask(
      {
        action: "解析与编译文档",
        object: data.task?.sourcePath ?? data.observationObject ?? "文档",
        capability: "aggregate",
      },
      async (observation) => {
        if (data.resourcePlan) process.env.AIRI_COMPILER_RESOURCES = JSON.stringify(data.resourcePlan);
        if (data.primeSemanticArticle) {
          observation.current(data.observationObject ?? "语义正文流", "准备正文语义流");
          observation.opaque("等待既有语义单元结果流；追加成功后按单元计数");
          return primeDocumentPage(data, pageState);
        }
        const started = performance.now();
        const documentTimings = {
          startedAtMs: performance.timeOrigin + started,
          frontendComputeMs: 0,
          highlightComputeMs: 0,
        };
        const { task, kit, cacheRoot, codeKey, pageKey, force } = data;
        const frontKey = task.frontKey ?? data.frontKey;
        // Parsing owns the durable document namespace. Reads and diagnostics
        // below still use the captured physical file in task.sourcePath.
        const syntaxDocument = documentTaskLocation(task, { includeImages: false }).sourcePath;
        const quality = task.qualityAlgorithm ? documentQualityForTask(task) : null;
        const session = new CompilerSession(cacheRoot, { force, privateMemo: "semantic-query" });
        const syntaxPersistence = syntaxSessionStore(cacheRoot, data.syntaxKey);
        const code = { highlighted: 0, reused: 0 };
        const codeMeter = observation.meter("code", { unit: "代码产物" });
        const source = { workerInputReads: 0, workerInputBytes: 0 };
        const syntax = {};
        let syntaxTrial = null;
        let syntaxReference;
        let ephemeralSyntax = false;
        let documentUnitTrial = null;
        let sourceInput;
        let savedEdit;
        let inputEvidence;
        if (task.sourceEdit !== undefined) {
          if (task.edit !== undefined || typeof task.md !== "string")
            throw Object.assign(Error("invalid saved edit input snapshot"), { code: "DOC_EDIT_SNAPSHOT" });
          inputEvidence = documentInput(task.md, {
            expectedDigest: task.hash,
            onWork: (delta) => Object.assign(syntax, delta),
          });
          // This check also runs on a front-end CAS hit and in a fresh worker.
          savedEdit = verifySavedDocumentEdit(task.md, task.sourceEdit);
        }
        if (task.edit !== undefined) {
          if (!syntaxCache) throw Error("document edit has no accepted worker generation");
          syntaxTrial = syntaxCache.begin(syntaxDocument, task.edit, { force });
          if (syntaxTrial.generation !== task.hash) throw Error("document edit snapshot mismatch");
        }
        let preparedSemanticBlocks = data.preparedSemanticBlocks
          ? new Map(data.preparedSemanticBlocks)
          : undefined;
        if (data.frontHandoff) session.force = false;
        let frontendComputed = false;
        let capturedImageBytes;
        const documentParameters = documentCacheParameters(task, COMMENT_RULE_VERSION);
        const documentDependencies = [
          frontKey,
          task.hash,
          task.imageKey,
          task.symbolKey ?? null,
          task.sourceMetadataHash ?? null,
          task.sourceStatusKey ?? null,
        ];
        const compiled = await cachedDocument(
          session,
          documentParameters,
          documentDependencies,
          async ({ allowStoredReferences = true } = {}) => {
            frontendComputed = true;
            if (!allowStoredReferences) {
              documentUnitTrial = null;
              preparedSemanticBlocks = undefined;
            }
            const frontendStarted = performance.now();
            let frontendTask;
            let md = syntaxTrial?.source ?? task.md;
            if (md === undefined) {
              const bytes = await readFile(task.sourcePath);
              source.workerInputReads++;
              source.workerInputBytes += bytes.length;
              md = bytes.toString("utf8");
            }
            try {
              inputEvidence = documentInput(md, {
                evidence: syntaxTrial?.inputEvidence ?? inputEvidence,
                expectedDigest: task.hash,
                onWork: (delta) => Object.assign(syntax, delta),
              });
            } catch (cause) {
              throw Error(`input changed while building or input snapshot mismatch: ${task.sourcePath}`, {
                cause,
              });
            }
            const { compileDocument: compileWithHost } = task.qualityAlgorithm
              ? await import("./document/document-core.mjs")
              : await import("./document/document.mjs");
            const hostInputs = task.checkedSourceSafetyDigest
              ? capturedHostInputs.admittedDocumentHostInputs(task.checkedSourceSafetyDigest)
              : capturedHostInputs;
            const compileDocument = (raw, options) => compileWithHost(raw, options, hostInputs);
            const { semanticKernel } = await import(pathToFileURL(kit).href);
            const { contextFragmentCacheStats } = await import("../plugins/sections/context.mjs");
            const contextBefore = contextFragmentCacheStats();
            const loadFrontendTask = async () => {
              if (frontendTask) return frontendTask;
              if (task.sourceMetadataReference && task.sourceMetadata == null) {
                if (
                  task.sourceMetadataReference.kind === "source-metadata" &&
                  task.sourceMetadataHash !== task.sourceMetadataReference.sourceHash
                )
                  throw TypeError("source metadata reference differs from captured source hash");
                if (
                  sourceMetadataOwner?.document !== syntaxDocument ||
                  sourceMetadataOwner.store !== session.store.root
                )
                  sourceMetadataOwner = {
                    document: syntaxDocument,
                    store: session.store.root,
                    reader: createSourceProofMetadataReader({ store: session.store }),
                  };
                const sourceMetadata = await sourceMetadataOwner.reader.read(task.sourceMetadataReference, {
                  signal: data.signal,
                  onWork: (counts) => {
                    for (const [name, value] of Object.entries(counts))
                      syntax[name] = (syntax[name] ?? 0) + value;
                  },
                });
                frontendTask = { ...task, sourceMetadata };
              } else {
                sourceMetadataOwner = undefined;
                frontendTask = await hydrateSourceTask(session.store, task, {
                  onWork: (counts) => {
                    for (const [name, value] of Object.entries(counts))
                      syntax[name] = (syntax[name] ?? 0) + value;
                  },
                });
                sourceInput = sourceInputs.capture(syntaxDocument, frontendTask.sourceMetadata ?? null);
                frontendTask = { ...frontendTask, sourceMetadata: sourceInput.value };
              }
              return frontendTask;
            };
            if (
              allowStoredReferences &&
              data.allowStoredParagraph !== false &&
              !force &&
              !syntaxTrial &&
              !syntaxCache?.entries.has(syntaxDocument) &&
              task.previousCommandInputs
            ) {
              const { compileStoredParagraph } =
                await import("./article/regions/stored-paragraph-frontend.mjs");
              await loadFrontendTask();
              const stored = await compileStoredParagraph({
                source: md,
                data: { ...data, task: frontendTask },
                session,
                syntaxPersistence,
                compileDocument,
                makeOptions: (capturedTask) =>
                  documentTaskOptions(
                    { ...data, task: capturedTask },
                    {
                      session,
                      semanticKernel,
                      source: md,
                      inputEvidence,
                      onImageInputs: (bytes) => {
                        capturedImageBytes = bytes;
                      },
                      onWork: (delta) => Object.assign(syntax, delta),
                      onPreparedRegions: (entries) => {
                        preparedSemanticBlocks = new Map(entries);
                      },
                    },
                  ),
                onWork: (delta) => Object.assign(syntax, delta),
              });
              if (stored) {
                documentUnitTrial = stored.state;
                syntaxReference = stored.syntaxReference;
                documentTimings.frontendComputeMs += performance.now() - frontendStarted;
                return stored.document;
              }
            }
            let parsed = syntaxTrial;
            {
              const { SyntaxCache } = await import("./document/syntax/syntax-cache.mjs");
              const resources = data.resourcePlan ?? {};
              const large = Boolean(resources.retainedLargeWorkerBytes);
              const retain = Boolean(data.incrementalSyntax);
              // A one-shot build also needs its accepted syntax generation to
              // restore unit producers. Its lease ends with this document; it
              // does not require a retained development worker or explicit edits.
              const restoreBaseline =
                !force && task.previousDocumentArtifact && task.syntaxBaseDigest && syntaxPersistence;
              // Only the private task port carries the title worker's product.
              // The actual Markdown bytes have already been checked against
              // task.hash. An edit or prior generation keeps its own identities.
              const coldLimit = Math.min(512 * 2 ** 20, Math.floor((task.memoryBytes ?? 512 * 2 ** 20) / 4));
              const useAdmission =
                !retain &&
                !force &&
                !syntaxTrial &&
                !savedEdit &&
                !restoreBaseline &&
                admittedSyntax &&
                admittedSyntax.document === syntaxDocument &&
                admittedSyntax.hash === task.hash &&
                admittedSyntax.implementation === data.syntaxKey &&
                admittedSyntax.bytes === task.bytes &&
                admittedSyntax.bytes <= 20 * 2 ** 20 &&
                admittedSyntax.charge <= coldLimit;
              ephemeralSyntax = Boolean(!retain && (restoreBaseline || useAdmission));
              const cacheOptions = retain
                ? {
                    maxEntries: 1,
                    maxBytes: large
                      ? Math.min(256 * 2 ** 20, Math.floor(resources.retainedLargeWorkerBytes / 16))
                      : Math.min(32 * 2 ** 20, Math.floor(resources.retainedWorkerBytes / 8)),
                    maxSourceBytes: large ? 20 * 2 ** 20 : 2 ** 20,
                  }
                : ephemeralSyntax
                  ? {
                      maxEntries: 1,
                      maxBytes: coldLimit,
                      maxSourceBytes: 20 * 2 ** 20,
                    }
                  : { maxBytes: 0, maxEntries: 0, maxSourceBytes: 0 };
              const config = JSON.stringify(cacheOptions);
              if (syntaxCacheConfig !== config) {
                syntaxCache = new SyntaxCache({
                  ...cacheOptions,
                  onEvict: (document) => sourceInputs.remove(document),
                });
                sourceInputs.retire(syntaxCache.entries);
                syntaxCacheConfig = config;
              }
              if (ephemeralSyntax) syntaxCache.clear();
              if (useAdmission) {
                const { openAdmittedSyntax } = await import("./document/title/admitted-document-syntax.mjs");
                const snapshot = openAdmittedSyntax(admittedSyntax, syntaxDocument, md);
                if (snapshot && syntaxCache.restore(syntaxDocument, snapshot))
                  syntax.admittedSyntaxRestored = 1;
              }
              admittedSyntax = null;
              if (!force && !syntaxTrial && !useAdmission)
                await syntaxPersistence?.restore(syntaxCache, syntaxDocument, {
                  sourceDigest: savedEdit?.baseGeneration ?? task.syntaxBaseDigest ?? task.hash,
                  onWork: (delta) => Object.assign(syntax, delta),
                });
              parsed = syntaxTrial ??= syntaxCache.begin(syntaxDocument, md, {
                force,
                edits: savedEdit?.edits,
                editBaseGeneration: savedEdit?.baseGeneration,
                inputEvidence,
              });
              copySyntaxCounters(syntax, parsed.counters);
            }
            const resources = currentTaskResources();
            const blockPool =
              resources &&
              !task.blockWorkers &&
              !data.incrementalSyntax &&
              data.executionPasses?.sharedHighlight
                ? sharedHighlightPool(resources)
                : task.highlightWorkers > 1 && !data.incrementalSyntax
                  ? new HighlightPool({ workers: task.highlightWorkers })
                  : null;
            let frontendFailure;
            try {
              if (parsed?.snapshot) {
                const { DocumentUnitState } = await import("./article/units/document-unit-state.mjs");
                documentUnitTrial = allowStoredReferences
                  ? (documentUnitStates.get(syntaxDocument) ?? new DocumentUnitState()).fork()
                  : new DocumentUnitState();
                if (!force && allowStoredReferences)
                  documentUnitTrial.restoreBaseline({
                    artifact: task.previousDocumentArtifact,
                    sourceDigest: task.syntaxBaseDigest,
                    syntax: syntaxCache?.entries.get(syntaxDocument)?.session.current,
                  });
              }
              await loadFrontendTask();
              const frontendData = { ...data, task: frontendTask };
              const document = await observation.phase(
                "建立文档模型",
                () =>
                  compileDocument(
                    md,
                    documentTaskOptions(frontendData, {
                      onImageInputs: (bytes) => {
                        capturedImageBytes = bytes;
                      },
                      session,
                      semanticKernel,
                      source: md,
                      syntax: parsed?.snapshot,
                      documentUnitState: documentUnitTrial,
                      syntaxPersistence,
                      inputEvidence,
                      onWork: (delta) => {
                        Object.assign(syntax, delta);
                        currentObservation()?.current(task.sourcePath, "完成语法/领域模型检查点");
                      },
                      blockPool,
                      onPreparedRegions: (entries) => {
                        preparedSemanticBlocks = new Map(entries);
                      },
                      blockCache: async (input, compute) => {
                        let computed = false;
                        const result = await coordinatedNode(
                          port,
                          session,
                          "code-block",
                          2,
                          { input: digest(canonical(input)) },
                          [codeKey],
                          async () => {
                            computed = true;
                            const highlightStarted = performance.now();
                            try {
                              return await compute();
                            } finally {
                              documentTimings.highlightComputeMs += performance.now() - highlightStarted;
                            }
                          },
                        );
                        code[computed ? "highlighted" : "reused"]++;
                        codeMeter.add();
                        observation.update({ highlighted: code.highlighted, reusedCode: code.reused });
                        return result.value;
                      },
                    }),
                  ),
                {
                  object: task.sourcePath,
                  action: "建立文档模型",
                  capability: "opaque",
                  reason: "加载语法与领域模型；单次同步解析没有内部行计数",
                },
              );
              const contextAfter = contextFragmentCacheStats();
              if (contextBefore && contextAfter) {
                syntax.contextFragmentCacheHits = contextAfter.hits - contextBefore.hits;
                syntax.contextFragmentCacheMisses = contextAfter.misses - contextBefore.misses;
                syntax.contextFragmentCacheEvictions = contextAfter.evictions - contextBefore.evictions;
              }
              documentTimings.frontendComputeMs += performance.now() - frontendStarted;
              syntaxReference = await syntaxPersistence?.persist(parsed, {
                onWork: (delta) => Object.assign(syntax, delta),
              });
              const dialects = documentSyntaxDialects(parsed?.snapshot);
              if (dialects) document.metadata.compilerDialects = dialects;
              return document;
            } catch (error) {
              frontendFailure = error;
              throw error;
            } finally {
              if (parsed) copySyntaxCounters(syntax, parsed.counters);
              if (ephemeralSyntax && frontendFailure) syntaxCache.clear();
              await finishWithCleanup(frontendFailure, [() => blockPool?.close()]);
            }
          },
          {
            acceptedResult:
              !force && task.previousPage?.sourceHash === task.hash && task.previousPage.documentModelKey
                ? {
                    key: task.previousPage.documentModelKey,
                    digest: task.previousPage.documentArtifact,
                  }
                : undefined,
            validate(value) {
              return (
                (task.qualityAlgorithm
                  ? neutralDocumentQuality(value?.metadata, task.hash)
                  : validCommentGate(value?.metadata?.commentGate, task.commentReview)) &&
                (!data.captureDevelopmentBaseline || value?.metadata?.inputDigest === task.hash)
              );
            },
          },
        );
        const frontendDependencies = documentImplementationEvidence(
          task,
          data.frontCoreKey,
          compiled.value.metadata.compilerDialects,
        );
        await rememberDocumentFrontendEvidence(session, task, data.frontCoreKey, frontendDependencies);
        const refinedFrontKey = documentFrontendImplementation(
          {
            full: data.frontKey,
            core: data.frontCoreKey,
            domain: data.domainKey,
            web: data.webKey,
          },
          task,
          frontendDependencies,
        );
        syntax.documentImageRecipeAliases = Number(
          Boolean(
            await rememberDocumentImageEvidence(
              session,
              task,
              refinedFrontKey,
              compiled.value.metadata.imageDependencies,
              {
                compiled,
                parameters: documentParameters,
                dependencies: documentDependencies,
                assetBytes: capturedImageBytes,
              },
            ),
          ),
        );
        session.force = Boolean(force);
        if (data.frontHandoff && compiled.digest !== data.frontHandoff.digest)
          throw Error("document phase handoff identity changed");
        await documentUnitTrial?.publish();
        syntaxTrial?.commit();
        syntaxReference ??= await syntaxPersistence?.reference(syntaxDocument, task.hash);
        if (documentUnitTrial) {
          documentUnitTrial.accept();
          documentUnitStates.set(syntaxDocument, documentUnitTrial);
        }
        if (ephemeralSyntax) syntaxCache.clear();
        sourceInput?.accept();
        sourceInputs.retire(syntaxCache?.entries);
        for (const path of documentUnitStates.keys())
          if (!syntaxCache?.entries.has(path)) documentUnitStates.delete(path);
        if (!syntaxCache?.entries.has(sourceMetadataOwner?.document)) sourceMetadataOwner = undefined;
        if (syntaxTrial) copySyntaxCounters(syntax, syntaxTrial.counters);
        code.highlighted += syntax.frontendRegionHighlighted ?? 0;
        code.reused += syntax.frontendRegionReused ?? 0;
        documentTimings.highlightComputeMs += syntax.frontendRegionHighlightComputeMs ?? 0;
        observation.update({ highlighted: code.highlighted, reusedCode: code.reused });
        documentTimings.documentNodeMs = performance.now() - started;
        documentTimings.documentBodyNormalizeMs = compiled.bodyCounters.documentBodyNormalizeMs;
        documentTimings.documentBodyStoreMs = compiled.bodyCounters.documentBodyStoreMs;
        documentTimings.documentContributionPersistMs =
          compiled.bodyCounters.documentContributionPersistMs ?? 0;
        documentTimings.documentBodyTreePatches = compiled.bodyCounters.documentBodyTreePatches;
        documentTimings.documentBodyTreeFallbacks = compiled.bodyCounters.documentBodyTreeFallbacks;
        documentTimings.documentBodyTreeBuilds = compiled.bodyCounters.documentBodyTreeBuilds;
        documentTimings.documentNodeOtherMs = compiled.bodyCounters.documentNodeOtherMs;
        if (data.frontOnly && (compiled.value.semanticDocument || compiled.value.semanticContributions))
          return {
            frontHandoff: { digest: compiled.digest },
            syntaxReference,
            retainedInputs: syntaxCache?.retainedInputs() ?? [],
            preparedSemanticBlocks: [...(preparedSemanticBlocks ?? [])],
            counters: session.counters,
            code,
            syntax,
            documentTimings,
            ...source,
          };
        const retainPage = Boolean(data.incrementalSyntax);
        const pageStarted = performance.now();
        const { page, currentSearchProjection } = await observation.phase(
          {
            action: "生成阅读页面与旁挂资源",
            actionId: "document.page",
            object: task.sourcePath,
            capability: "opaque",
            reason: "页面投影与原生序列化在既有检查点报告；无统一完成总量",
          },
          () =>
            renderDocumentPage({
              contentTransport: contentPageTransport,
              data: {
                ...data,
                retainPage,
                retainSearchProjection: Boolean(
                  retainPage && task.pipeline === "document" && task.collection,
                ),
              },
              session,
              compiled,
              syntax,
              preparedSemanticBlocks,
              documentUnitState: documentUnitTrial,
              state: pageState,
              // A repair may rebuild the frontend inside this page isolate. Those
              // live syntax/unit objects still need the complete document lease.
              nativePageMemoryHandoff: data.nativePageMemoryHandoff ? () => !frontendComputed : undefined,
            }),
        );
        documentTimings.pageMs = performance.now() - pageStarted;
        let searchDelta = null;
        const deltaStarted = performance.now();
        if (
          !force &&
          currentSearchProjection &&
          searchProjectionEntry?.relative === task.relative &&
          searchProjectionEntry.algorithmKey === pageKey &&
          searchProjectionEntry.body === task.previousSearchBody &&
          currentSearchProjection.body === page.search?.body
        ) {
          const delta =
            searchBlockDeltaNative(searchProjectionEntry.projection, currentSearchProjection.projection, {
              onWork: (value) => Object.assign(syntax, value),
            }) ??
            searchBlockDeltaCompact(searchProjectionEntry.projection, currentSearchProjection.projection);
          if (delta.eligible)
            searchDelta = {
              from: searchProjectionEntry.body,
              to: currentSearchProjection.body,
              delta,
              header: Object.fromEntries(
                ["relative", "n", "t", "includeInSite", "metadataOk"].map((name) => [
                  name,
                  currentSearchProjection.projection[name],
                ]),
              ),
            };
        }
        if (
          !searchDelta &&
          !force &&
          data.incrementalSyntax &&
          task.pipeline === "document" &&
          task.collection &&
          page.pageTemplatesReused === 1 &&
          task.previousPage?.search &&
          task.previousPage.search.body === task.previousSearchBody &&
          task.previousPage.pageTemplate?.algorithmKey === pageKey &&
          typeof task.previousPage.documentModelKey === "string" &&
          task.previousPage.documentModelKey !== compiled.key
        ) {
          // A different model key makes page-template's restore `owned` check
          // false. For storage 2 that restore has verified the entire current
          // search closure, which the build's reader lease keeps available.
          searchDelta = await restoredSearchDelta(session.store, task.previousPage.search, page.search, {
            signal: data.signal,
          });
        }
        if (currentSearchProjection) searchProjectionEntry = currentSearchProjection;
        documentTimings.searchDeltaComputeMs = performance.now() - deltaStarted;
        documentTimings.totalMs = performance.now() - started;
        // A stored paragraph need not retain a native syntax tree. Its accepted
        // page still belongs to this document and occupies the same cold-task
        // memory envelope. Report that affinity independently of parser residency;
        // every page consumer continues to authenticate its own generation.
        const retainedInputs = new Set(syntaxCache?.retainedInputs() ?? []);
        if (retainPage && pageState.document === syntaxDocument && pageState.unitArticle)
          retainedInputs.add(keyOf("document-syntax", syntaxDocument));
        return {
          counters: session.counters,
          code,
          syntax,
          retainedInputs: [...retainedInputs],
          ...(quality ? { quality } : {}),
          commentBypasses: quality?.summary.bypasses ?? compiled.value.metadata.commentGate?.bypasses ?? [],
          sourceStatus: compiled.value.metadata.sourceStatus ?? null,
          documentArtifact: compiled.digest,
          documentModelKey: compiled.key,
          frontendKey: refinedFrontKey,
          frontendDependencies,
          syntaxReference,
          imageDependencies: compiled.value.metadata.imageDependencies ?? null,
          documentTimings,
          searchDelta,
          ...source,
          ...compiled.bodyCounters,
          ...page,
          symbolOutputs: compiled.value.symbols?.outputs ?? {},
        };
      },
    ),
  );

await serveArtifactTasks(async (data, port, admittedSyntax) => {
  data = bindDocumentAlgorithms(data);
  for (let attempt = 0; ; attempt++) {
    try {
      return await withStoredLogicalRangeReadScope(() =>
        renderTask(data, port, attempt ? null : admittedSyntax),
      );
    } catch (error) {
      const busy = error.code === "ERR_SQLITE_ERROR" && [5, 6].includes(error.errcode & 255);
      if (attempt === 2 || !data.task || (!busy && error.code !== "UNIT_DIRECTORY_CONCURRENT")) throw error;
      // Concurrent builds share derived catalogue rows. Reopen the document
      // against the winning revision without retaining the losing trial.
      documentUnitStates.delete(documentTaskLocation(data.task, { includeImages: false }).sourcePath);
      await delay(25 * (attempt + 1), undefined, { signal: data.signal });
    }
  }
});
