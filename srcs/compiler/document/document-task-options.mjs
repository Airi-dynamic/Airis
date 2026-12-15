import { documentQualityInput } from "../authoring/document-quality.mjs";
import { captureDocumentImageInputs } from "../renderer/assets/compile-images.mjs";
import { documentTaskLocation } from "./document-task-location.mjs";
import { compilerQueryStore } from "../storage/query/query-store.mjs";
import { digest } from "../storage/content-identity.mjs";
import { syntaxSessionStore } from "./syntax/syntax-session-store.mjs";
import { REVIEW_NATIVE_DELIVERY } from "../review/review-web-unit.mjs";

/** A worker can serve collections with different symbol inputs. Apply the
 * selected frontend, region and page keys before rendering or saving a draft. */
export function bindDocumentAlgorithms(data) {
  const algorithms = data.task?.documentAlgorithms;
  return algorithms ? { ...data, ...algorithms } : data;
}

/** One host adapter for batch workers and retained development documents.
 * Scheduling handles are supplied by the caller; frozen semantic inputs are
 * copied from the same admitted document task. */
export function documentTaskOptions(
  data,
  {
    session,
    semanticKernel,
    source,
    syntax,
    onWork,
    onBlockSpans,
    blockPool,
    blockCache,
    onPreparedRegions,
    developmentDraft = false,
    documentUnitState,
    onImageInputs,
    syntaxPersistence = syntaxSessionStore(data.cacheRoot, data.syntaxKey),
    inputEvidence,
  } = {},
) {
  const { task, cacheRoot, frontKey, codeKey, analysisKey, force } = data;
  // Document-owned resources (inline apps, collection examples) key this
  // document's regions only; other documents keep their cached units.
  const documentResources =
    (task.inlineAppKey ?? "") + (task.exampleKey ? "@examples:" + task.exampleKey : "");
  // Scheduling flags may choose workers, never the document's semantic or
  // shard model. A small serial document uses the same producer inline.
  // Capture only this document's physical image dependencies before switching
  // the compiler to its durable logical address. Reuse the same syntax lease.
  const captured =
    task.documentPath !== undefined && task.assetBytes === undefined
      ? captureDocumentImageInputs(source, {
          sourcePath: task.sourcePath,
          syntax,
          ...(task.imageRoot ? { images: { assetRoot: task.imageRoot } } : {}),
        })
      : null;
  onImageInputs?.(captured?.images.assetBytes ?? task.assetBytes);
  const location = documentTaskLocation(
    captured ? { ...task, assetBytes: captured.images.assetBytes } : task,
  );
  const nativeDocument =
    (task.pipeline ?? "document") === "document" ||
    (task.pipeline === "review" && REVIEW_NATIVE_DELIVERY > 0);
  const inline =
    (!task.blockWorkers && (nativeDocument || developmentDraft)) ||
    Boolean(
      data.incrementalSyntax && data.executionPasses?.semanticIR && data.executionPasses?.blockFrontend,
    );
  return {
    onWork,
    onBlockSpans,
    documentUnitState,
    syntaxPersistence,
    inputEvidence,
    syntaxBaseDigest: task.syntaxBaseDigest,
    syntaxDocument: task.sourcePath,
    profilePlugins: process.env.AIRI_COMPILER_PROFILE_PLUGINS === "1",
    fastContextRaw: true,
    syntax,
    ...(captured?.syntaxInput ? { syntaxInput: captured.syntaxInput } : {}),
    domainStore: compilerQueryStore(session, data.domainKey ?? digest(frontKey)),
    webStore: compilerQueryStore(session, data.webKey ?? digest(frontKey)),
    reviewStore: compilerQueryStore(session, digest(frontKey)),
    domainRuntime: semanticKernel,
    sourcePath: location.sourcePath,
    inlineAppInputs: task.inlineAppInputs,
    sourceMetadata: task.sourceMetadata ?? null,
    sourceDiagnostics: task.sourceDiagnostics ?? [],
    sourceExcerptAudit: task.sourceExcerptAudit,
    title: task.title,
    pipeline: task.pipeline,
    commentReview: task.commentReview,
    checks: task.checks,
    authoredAudit: task.authoredAudit,
    // Drafts consume the edited source, while the retained task names the
    // accepted baseline. This binds neutral model data, never audit authority.
    ...(task.qualityAlgorithm
      ? { qualityInput: documentQualityInput(developmentDraft ? digest(source) : task.hash) }
      : {}),
    revision: location.revision,
    images: location.images,
    exampleAssets: task.exampleAssets,
    symbols: task.symbols ?? null,
    blockPool,
    blockCache,
    blockRegions:
      task.blockWorkers || inline || developmentDraft
        ? {
            workers: task.blockWorkers || 1,
            inline: developmentDraft ? true : inline,
            // Region execution can borrow admitted graph leaves without
            // selecting a separate document/page consumer or phase handoff.
            elasticInline:
              nativeDocument &&
              !developmentDraft &&
              !data.incrementalSyntax &&
              Boolean(data.executionPasses?.taskGraph && data.executionPasses?.blockFrontend),
            inlineBudget: {
              memoryBytes: task.memoryBytes,
              io: data.resourcePlan?.io ?? 1,
              workers: data.resourcePlan?.workers ?? 1,
            },
            cacheRoot,
            codeKey,
            regionKey: documentResources ? digest(data.regionKey + documentResources) : data.regionKey,
            unitDirectoryKey: digest(frontKey + documentResources),
            analysisKey,
            force,
            semanticIR:
              nativeDocument ||
              developmentDraft ||
              (data.executionPasses?.semanticIR ?? process.env.AIRI_COMPILER_SEMANTIC_IR === "1"),
            semanticPage: nativeDocument || developmentDraft || data.executionPasses?.blockPage !== false,
            ...(developmentDraft ? { developmentDraft: true } : {}),
            onPreparedRegions,
          }
        : null,
  };
}
