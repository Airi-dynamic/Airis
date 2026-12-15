import { commentsEnabled, sourcesEnabled } from "./title/collection-checks.mjs";
import { currentObservation } from "../../platform/task-progress.mjs";
import { inDiagnosticContext } from "../execution/diagnostics.mjs";
import { compileMarkdown } from "./syntax/markdown.mjs";
import { resolveSourceMetadata } from "../source/metadata/source-metadata-model.mjs";
import {
  sourceManifestEntry,
  sourceManifestEntryFromChunks,
} from "../source/metadata/source-manifest-value.mjs";
import { validateDocumentTitle } from "../../plugins/markdown/document-title-model.mjs";
import { ACTIVE_DSL_FENCES } from "../../plugins/sections/custom-block-validation.mjs";
import { isSupportedCodeLanguage } from "../../scripts/authoring/comments/code-language-registry.mjs";
import { prepareReviewAdmission, readReviewAdmission } from "../review/review-admission.mjs";
import { createDocumentSyntax, readSelectedDocumentSyntax } from "./syntax/document-syntax.mjs";
import { deriveCompileOptions, prepareCompileRequest } from "../execution/compile-request.mjs";
import { captureDocumentImageInputs } from "../renderer/assets/compile-images.mjs";
import { imageSource, localImageDependencies } from "../../plugins/markdown/remark-local-images.mjs";
import path from "node:path";
import { documentInput, readDocumentInput } from "./input/document-input.mjs";
import { bindDocumentOrigin } from "./input/document-origin.mjs";

// Public/worker hosts capture external inputs and supply optional proof capabilities.
// The model depends on those captured facts, never the host's I/O implementation.
/** Validated document IR. Renderer inputs are persisted beside semantic output,
 * so a stylesheet/client edit does not reload source or repeat validation and
 * metadata projection. Scheduling and output paths are not semantic inputs. */
export async function compileDocument(raw, options = {}, hostInputs = null) {
  options = {
    ...options,
    inputEvidence: documentInput(raw, { evidence: options.inputEvidence, onWork: options.onWork }),
  };
  // Resource capture must borrow the admitted author tree too; otherwise the
  // CLI would parse it again for images before core admission could reuse it.
  if (options.reviewAdmission) {
    const { syntaxInput } = readReviewAdmission(options.reviewAdmission, raw, options.sourcePath);
    if (options.syntaxInput && options.syntaxInput !== syntaxInput)
      throw Error("conflicting review syntax input");
    options = { ...options, syntaxInput };
  }
  return inDiagnosticContext({ stage: "render", file: options.sourcePath }, () =>
    compileDocumentCore(
      raw,
      captureDocumentImageInputs(
        raw,
        hostInputs ? hostInputs.captureHostDocumentInputs(raw, options) : options,
      ),
      hostInputs,
    ),
  );
}
async function compileDocumentCore(raw, capturedOptions, hostInputs) {
  const observation = currentObservation();
  observation?.current(capturedOptions.sourcePath ?? "独立 Markdown", "建立文档语法、源码与领域模型");
  observation?.opaque("语法/领域投影为单次同步计算；后续语义单元由调度器独立计数");
  const { pipeline = "document", title, ...options } = capturedOptions;
  /* 行尾注释对齐由 remark-align-comments 在渲染期对围栏内容完成：Markdown
     正文、源码摘要与逐行说明门禁都基于作者原文，不需要预处理，也就没有
     “源码未对齐”这种门禁失败。 */
  const externalQuality =
    options.qualityInput?.version === 1 &&
    options.qualityInput.inputDigest === readDocumentInput(options.inputEvidence, raw).digest;
  if (options.qualityInput && !externalQuality) throw Error("quality input does not match document bytes");
  const enforceCommentReview = commentsEnabled(options) && options.commentReview !== "preview";
  const md = raw;
  let review = options.reviewAdmission
    ? readReviewAdmission(options.reviewAdmission, md, options.sourcePath)
    : null;
  if (review && pipeline !== "review") throw Error("review admission requires the review pipeline");
  const syntaxInput = review?.syntaxInput ?? options.syntaxInput ?? createDocumentSyntax(md, options);
  const imageDependencies = new Set(
    options.documentUnitState?.imageDependencies?.(md) ??
      localImageDependencies(
        readSelectedDocumentSyntax(syntaxInput, md, ["image", "imageReference", "definition", "code"]),
        options.sourcePath ?? "<input>",
      ),
  );
  const imageSourcePath = imageSource(options.sourcePath ?? "<input>", options.images);
  const resolveSources = () =>
    resolveSourceMetadata(md, options.sourceMetadata, {
      tree: readSelectedDocumentSyntax(syntaxInput, md, ["code", "heading"]),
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
  if (!hostInputs && options.symbols)
    await prepareCompileRequest(md, capturedOptions, { symbolsSupported: false });
  let units;
  const sourceUnits = () => (units ??= sourcePlan.units);
  const sourceCommentFailures = [],
    sourceProofUnverified = [...(sourcePlan?.diagnostics ?? [])];
  const audit = options.sourceExcerptAudit;
  const exactExcerptAudit =
    audit?.version === 1 &&
    audit.inputDigest === readDocumentInput(options.inputEvidence, md).digest &&
    Array.isArray(audit.proofs) &&
    Array.isArray(audit.sourceCommentFailures) &&
    Array.isArray(audit.sourceProofUnverified);
  const sourceProofPending =
    options.sourceDiagnostics?.some((item) => item.reason === "source-verification-pending") ||
    (!externalQuality && !enforceCommentReview && !exactExcerptAudit);
  let sourceProofs = new Map();
  if (!sourcesEnabled(options)) {
    // Disabled provenance stays explicitly disabled, never verified.
  } else if (exactExcerptAudit && !sourceProofPending) {
    sourceProofs = new Map(audit.proofs);
    sourceCommentFailures.push(...audit.sourceCommentFailures);
    sourceProofUnverified.push(...audit.sourceProofUnverified);
  } else if (externalQuality && !sourceProofPending) {
    // The production queue owns proof execution. A missing captured audit is
    // neither a pending task nor permission to run hidden synchronous work.
    for (const unit of sourceUnits().filter((unit) => unit.source && unit.excerpt))
      sourceProofUnverified.push({
        source: unit.source,
        ...(unit.lines === undefined ? {} : { range: unit.lines }),
        markdownLine: unit.excerpt.position.start.line,
        reason: options.symbols || options.readSource ? "source-audit-unavailable" : "missing-source-reader",
        detail: "当前输入没有已完成的冻结源码摘抄证明；符号导航已停用",
      });
  } else if (hostInputs && !sourceProofPending) {
    sourceProofs = await hostInputs.verifiedOriginalExcerpts(md, {
      ...options,
      sourcePlan,
      syntaxInput,
      onCommentIntegrity: (failures) => sourceCommentFailures.push(...failures),
      onUnverified: (item) => sourceProofUnverified.push(item),
    });
  }
  const sourceDiagnostics = [...(options.sourceDiagnostics ?? [])];
  if (sourceProofPending && !sourceDiagnostics.some((item) => item.reason === "source-verification-pending"))
    sourceDiagnostics.push({
      reason: "source-verification-pending",
      error: "精确摘抄证明尚未完成；符号导航已停用",
    });
  if (!hostInputs && sourcesEnabled(options))
    for (const unit of sourceUnits().filter((unit) => unit.source && unit.excerpt))
      sourceProofUnverified.push({
        source: unit.source,
        ...(unit.lines === undefined ? {} : { range: unit.lines }),
        markdownLine: unit.excerpt.position.start.line,
        reason: "portable-source-proof-unavailable",
        detail: "独立编译器没有冻结源码校验能力，不能把来源标签当作原注释保全证据",
      });
  for (const pending of sourceDiagnostics) {
    if (pending.reason === "orphan-reference") continue;
    for (const unit of sourceUnits().filter(
      (unit) => unit.source && unit.excerpt && (!pending.source || pending.source === unit.source),
    )) {
      if (pending.id && !unit.referenceIds?.includes(pending.id)) continue;
      if (pending.markdownLine && pending.markdownLine !== unit.excerpt.position.start.line) continue;
      if (
        sourceProofUnverified.some(
          (item) =>
            item.source === unit.source &&
            item.range === unit.lines &&
            item.markdownLine === unit.excerpt.position.start.line,
        )
      )
        continue;
      sourceProofUnverified.push({
        source: unit.source,
        ...(unit.lines === undefined ? {} : { range: unit.lines }),
        markdownLine: unit.excerpt.position.start.line,
        reason: pending.reason,
        detail: pending.error ?? "冻结来源身份与保留的来源证据不一致",
      });
    }
  }
  const { summary: commentGate } = externalQuality
    ? {}
    : options.checkCode(md, {
        audit: options.authoredAudit,
        syntaxInput,
        sourcePath: options.sourcePath,
        sourceProofs,
        boundLines: new Set(
          sourceUnits()
            .filter((unit) => unit.source && unit.excerpt)
            .map((unit) => unit.excerpt.position.start.line),
        ),
        sourceCommentFailures,
        sourceProofUnverified,
        enforceComments: enforceCommentReview,
        allowUnreasonedCommentSkip: options.allowUnreasonedCommentSkip === true,
        onCommentGate: options.onCommentGate,
        onWork: options.onWork,
      });
  const sourceManifest = sourcePlan
    ? sourceManifestEntryFromChunks(sourcePlan.sourceChunks())
    : sourceManifestEntry(md);
  if (pipeline === "review") {
    review ??= readReviewAdmission(
      await prepareReviewAdmission(md, options.sourcePath, {
        syntaxInput,
        store: options.reviewStore,
        runtime: options.domainRuntime,
        signal: options.signal,
        onQuery: options.onQuery,
        onWork: options.onWork,
      }),
      md,
      options.sourcePath,
    );
    if (!review.report.ok) {
      // Coverage and file events refer to a Git path, without an author line.
      // Keep it separate from the document location used by the diagnostics UI.
      const errors = review.report.errors.map((issue) => {
        const file = issue.document ?? issue.file;
        const message = issue.document ? `${issue.file} · ${issue.message}` : issue.message;
        const eventFile =
          issue.event &&
          review.manifest?.files.find(
            (item) => (item.newPath ?? item.oldPath) === issue.file && item.events.includes(issue.event),
          );
        const hint = eventFile
          ? `在对应 diff 的 events 中补入 {file: "${eventFile.id}", kind: ${issue.event}}。`
          : issue.document
            ? "按标注的版本和实际行号补充未解释的变更。"
            : "对照当前评审文档的版本清单、摘抄与解释。";
        return Object.assign(new Error(message), {
          code: "REVIEW_INPUT",
          diagnostic: { file, line: issue.line, hint },
        });
      });
      throw new AggregateError(errors, errors.map((item) => item.message).join("\n"));
    }
  }
  const { sections, ...compiled } = await compileMarkdown(
    md,
    deriveCompileOptions(capturedOptions, {
      ...options,
      syntaxInput,
      images: {
        ...options.images,
        onRead: (asset, bytes) => {
          imageDependencies.add(
            path.relative(path.dirname(imageSourcePath), asset).split(path.sep).join("/"),
          );
          options.images?.onRead?.(asset, bytes);
        },
      },
      reviewVersion: pipeline === "review",
      sourcePlan,
      sourceProofUnverified,
      symbols: options.symbols ? { ...options.symbols, unverified: sourceProofUnverified } : null,
      reviewManifest: review?.manifest,
      reviewModels: review?.models,
      fencePolicy:
        pipeline === "review"
          ? undefined
          : {
              active: ACTIVE_DSL_FENCES,
              supportedCodeLanguage: isSupportedCodeLanguage,
            },
    }),
  );
  const declaredTitle = validateDocumentTitle(compiled.documentPlan.title, options.sourcePath);
  if (title !== undefined && title !== declaredTitle)
    throw Error(`${options.sourcePath}: 传入标题与 Section 标题不一致`);
  const result = {
    version: 1,
    ...compiled,
    metadata: {
      title: declaredTitle,
      sections,
      sourceManifest,
      inputDigest: readDocumentInput(options.inputEvidence, raw).digest,
      ...(externalQuality ? { qualityInput: options.qualityInput } : { commentGate }),
      sourceStatus: {
        state: !sourcesEnabled(options)
          ? "disabled"
          : sourceProofUnverified.length
            ? "unverified"
            : "verified",
        diagnostics: sourceProofUnverified,
      },
      imageDependencies: [...imageDependencies].sort(),
    },
  };
  bindDocumentOrigin(result, compiled.documentPlan, {
    namespace: options.webNamespace,
    inputDigest: readDocumentInput(options.inputEvidence, raw).digest,
    syntax: options.syntax,
  });
  return result;
}
