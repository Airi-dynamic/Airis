import { collectDocumentComments } from "./authoring/comments/source-document-comments.mjs";
import { sourceProofMetadataEqual } from "./source/verification/source-proof-storage.mjs";
import "./content/content-store-host.mjs";
import { ContentStore, CompilerSession } from "./storage/storage-access.mjs";
import { contextSourceTargets } from "./source/metadata/source-metadata-projection.mjs";
import { withWorkerObservation, workerObservationFinal } from "../platform/worker-observation.mjs";
import { withTask } from "../platform/task-progress.mjs";
/** Read-only source evidence check. A worker result is not a success until exit. */
import { parentPort, workerData } from "node:worker_threads";
import {
  createSourceSession,
  readDocumentSources,
  frozenSourceReader,
} from "./source/metadata/source-metadata-files.mjs";
import { verifiedOriginalExcerpts } from "./authoring/comments/comment-source-proof.mjs";
import { digest } from "./storage/content-identity.mjs";
import { serializeError } from "./execution/diagnostics.mjs";
import { sourceMetadataForBuild } from "./authoring/build-source-metadata.mjs";
import { projectCompileSourceMetadata } from "./source/metadata/compile-source-metadata.mjs";
import { persistSourceMetadata } from "./source/metadata/source-metadata-reference.mjs";
import { existingSourceMarkdownAst } from "./authoring/maintenance/source-markdown-ast.mjs";
import {
  sourceVerificationInput,
  reusableSourceVerificationInput,
} from "./source/verification/source-verification-input.mjs";
import { sourceMetadataPath } from "./source/metadata/source-metadata.mjs";
import {
  captureSourceContextBindingFacts,
  restoreSourceContextBindingFacts,
} from "./source/bindings/source-context-binding-facts.mjs";

process.env.AIRI_COMPILER_RESOURCES = JSON.stringify(workerData.resourcePlan);
let session;
const work = {};
try {
  let sources, sourcePlan, sourceMatchFacts;
  const requestInput = workerData.includeExcerptAudit ? sourceVerificationInput(workerData.markdown) : null;
  await withWorkerObservation(workerData.observation, () =>
    withTask(
      "核验文档来源",
      async (progress) => {
        if (requestInput && reusableSourceVerificationInput(workerData.previousSourceProof, requestInput)) {
          progress.current(workerData.document, "恢复已核验的来源绑定");
          const previous = workerData.previousSourceProof;
          sources = {
            ...previous,
            sourceVerificationInput: requestInput,
            ...(previous.file !== undefined ? { file: sourceMetadataPath(workerData.document) } : {}),
            excerptAudit: { ...previous.excerptAudit, inputDigest: digest(workerData.markdown) },
          };
          sourcePlan = restoreSourceContextBindingFacts(
            workerData.markdown,
            existingSourceMarkdownAst(workerData.markdown),
            previous.sourceContextBindings,
          );
          // Matching hints remain private; exact source inputs and current
          // metadata/project epochs already certify this paragraph reuse.
          sourceMatchFacts = workerData.previousSourceMatchFacts;
          work.sourceVerificationInputReused = 1;
          return;
        }
        session = await createSourceSession(workerData.root, { lockText: workerData.lockText });
        sources = await readDocumentSources(workerData.document, {
          root: workerData.root,
          buildOnly: true,
          markdown: workerData.markdown,
          session,
          snapshot: { text: async () => workerData.metadataText },
          onSourcePlan: (plan) => {
            sourcePlan = plan;
          },
        });
        if (workerData.metadataAbsent) {
          // The empty reference set transported to this worker is not a file
          // read or author evidence. The exact inline excerpt is proved below.
          sources.metadata = null;
          sources.hash = null;
        }
        if (sourcePlan) {
          const reader = await frozenSourceReader(workerData.root, workerData.document, { session });
          progress.current(workerData.document, "提取冻结源码中的原注释");
          const comments = progress.meter("commentSources", { unit: "注释来源" });
          sources.documentComments = await collectDocumentComments(sourcePlan, async (target) => {
            const value = await reader(target);
            comments.add(1);
            return value;
          });
        }
        if (workerData.includeExcerptAudit) {
          progress.current(workerData.document, "核对摘抄与原注释");
          const excerpts = progress.meter("excerptSources", { unit: "摘抄来源" });
          let reader;
          const sourceCommentFailures = [],
            sourceProofUnverified = [];
          const proofs = await verifiedOriginalExcerpts(workerData.markdown, {
            sourceMetadata: sources.metadata,
            sourcePlan,
            matchRecipe: workerData.sourceMatchRecipe,
            previousMatchFacts: workerData.previousSourceMatchFacts,
            onMatchFacts: (facts) => {
              sourceMatchFacts = facts;
            },
            readSource: async (target) => {
              reader ??= await frozenSourceReader(workerData.root, workerData.document, { session });
              const value = await reader(target);
              excerpts.add(1);
              return value;
            },
            onCommentIntegrity: (failures) => sourceCommentFailures.push(...failures),
            onUnverified: (pending) => sourceProofUnverified.push(pending),
            onWork: (counts) => {
              for (const [key, count] of Object.entries(counts)) work[key] = (work[key] ?? 0) + count;
            },
          });
          sources.excerptAudit = {
            version: 1,
            inputDigest: digest(workerData.markdown),
            proofs: [...proofs],
            sourceCommentFailures,
            sourceProofUnverified,
          };
          sources.sourceVerificationInput = requestInput;
          const bindings = captureSourceContextBindingFacts(
            sourcePlan,
            existingSourceMarkdownAst(workerData.markdown),
          );
          if (bindings) sources.sourceContextBindings = bindings;
        }
      },
      {
        object: workerData.document,
        action: "读取冻结源码与来源绑定",
        capability: "opaque",
        reason: "初始化来源会话并解析文档，解析完成后按源码范围计数",
      },
    ),
  );
  let navigationOutline;
  const request = workerData.navigationOutline;
  // Navigation owns this optional entry's complete recipe. A static import
  // would make navigation-only edits invalidate the independent source proof.
  // Missing/failed optional work is retried by the ordinary navigation reader.
  if (
    request?.entry === new URL("./navigation/records/reader-navigation-outline.mjs", import.meta.url).href &&
    sourcePlan?.source === workerData.markdown &&
    sources?.hash === request.metadataHash &&
    sources.excerptAudit?.inputDigest === request.markdownHash
  ) {
    const tree = existingSourceMarkdownAst(workerData.markdown);
    if (tree) {
      const began = performance.now();
      try {
        const { readerNavigationOutline } = await import(request.entry);
        const projection = readerNavigationOutline({
          source: workerData.markdown,
          file: workerData.document,
          tree,
          plan: sourcePlan,
          reviewVersion: request.reviewVersion,
        });
        navigationOutline = {
          ...request,
          root: workerData.root,
          sourcePath: workerData.document,
          projection,
        };
        work.sourceNavigationOutlineComputed = 1;
      } catch {
        work.sourceNavigationOutlineFallback = 1;
      } finally {
        work.sourceNavigationOutlineMs = performance.now() - began;
      }
      if (request.portalOutlineKey && workerData.metadataCacheRoot) {
        const began = performance.now();
        try {
          // The portal has its own heading projection and recipe. Reuse the
          // original CommonMark tree, not the reader's bound section model,
          // and publish the exact memo its ordinary consumer already reads.
          const { documentOutline } = await import(
            new URL("../render/reader/document-outline.mjs", import.meta.url).href
          );
          const session = new CompilerSession(workerData.metadataCacheRoot, { force: true });
          await session.node(
            "portal-document-outline",
            1,
            { hash: request.markdownHash },
            [request.portalOutlineKey],
            () => documentOutline(workerData.markdown, { tree }),
          );
          work.sourcePortalOutlineComputed = 1;
        } catch {
          // This optional projection grants no source admission. Its normal
          // portal reader retains every parse/cache failure and fallback.
          work.sourcePortalOutlineFallback = 1;
        } finally {
          work.sourcePortalOutlineMs = performance.now() - began;
        }
      }
    }
  }
  if (sources && Object.hasOwn(sources, "metadata"))
    sources.metadata = workerData.persistSourceMetadata
      ? projectCompileSourceMetadata(sources.metadata)
      : sourceMetadataForBuild(sources.metadata);
  if (workerData.previousSourceMetadata && sources.metadata) {
    const began = performance.now();
    try {
      if (
        await sourceProofMetadataEqual(workerData.previousSourceMetadata, sources.metadata, {
          store: workerData.metadataCacheRoot ? new ContentStore(workerData.metadataCacheRoot) : undefined,
        })
      ) {
        const { metadata: _metadata, ...summary } = sources;
        sources = {
          ...summary,
          metadataReference: workerData.previousSourceMetadata,
          contextTargets: contextSourceTargets(sources.metadata),
        };
        work.sourceMetadataReferenceReused = 1;
      } else work.sourceMetadataReferenceFallback = 1;
    } catch {
      // The completed current verification remains authoritative. An absent
      // or damaged optimization subtree falls back to its full current model.
      work.sourceMetadataReferenceFallback = 1;
    } finally {
      work.sourceMetadataCompareMs = performance.now() - began;
    }
  }
  if (workerData.persistSourceMetadata && sources?.metadata) {
    const began = performance.now();
    // The verifier already owns this complete, authenticated result. Encode
    // it beside its producer instead of cloning the expanded evidence graph
    // into the coordinator. The coordinator authenticates the existing CAS
    // reference contract before publishing the ordinary source proof.
    const { metadata, ...summary } = sources;
    const contextTargets = contextSourceTargets(metadata);
    const metadataReference = await persistSourceMetadata(
      new ContentStore(workerData.metadataCacheRoot),
      metadata,
      sources.hash,
    );
    sources = { ...summary, metadataReference, contextTargets };
    work.sourceMetadataWorkerPersisted = 1;
    work.sourceMetadataWorkerPersistMs = performance.now() - began;
  }
  parentPort.postMessage({
    sources,
    // Internal computation hints are stored under the exact proof by the host;
    // they never enter completedSourceExcerptAudit or render admission facts.
    ...(sourceMatchFacts ? { sourceMatchFacts } : {}),
    // Never part of sources or its durable proof record.
    ...(navigationOutline ? { navigationOutline } : {}),
    metrics: { ...(session?.metrics ?? {}), ...work },
    observationFinal: workerObservationFinal(workerData.observation),
  });
} catch (error) {
  parentPort.postMessage({
    error: serializeError(error),
    observationFinal: workerObservationFinal(workerData.observation),
  });
} finally {
  session?.close();
}
