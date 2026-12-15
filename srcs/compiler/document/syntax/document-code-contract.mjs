import {
  scanRenderedMarkdownFences,
  renderedFenceOrigin,
} from "../../../scripts/authoring/comments/rendered-fence-inventory.mjs";
import { fenceLanguageIssue } from "../../../scripts/markdown/fence-contract.mjs";
import {
  isSupportedCodeLanguage,
  canonicalLanguage,
} from "../../../scripts/authoring/comments/code-language-registry.mjs";
import { commentGateDiagnostics } from "../../../scripts/authoring/comments/code-annotations.mjs";
import { ACTIVE_DSL_FENCES } from "../../../plugins/sections/custom-block-fences.mjs";
import { readSelectedDocumentSyntax } from "./document-syntax.mjs";
import { COMMENT_RULE_VERSION } from "../../../scripts/authoring/comments/code-annotations.mjs";
import { digest } from "../../storage/content-identity.mjs";
import { SOURCE_PROOF_POLICY } from "../../source/verification/source-proof-policy.mjs";

/** One authored-code contract for repository and portable entrypoints.
 * Source provenance and explanation quality are checked independently. Policies only control whether
 * a diagnostic blocks this invocation; the diagnostic itself is never hidden. */
export function checkDocumentCode(
  markdown,
  {
    sourcePath = "<input>",
    sourceProofs = new Map(),
    fencePolicy,
    boundLines = new Set(),
    sourceCommentFailures = [],
    sourceProofUnverified = [],
    enforceComments = true,
    allowUnreasonedCommentSkip = false,
    onCommentGate,
    onWork,
    syntaxInput,
  } = {},
) {
  const fences = scanRenderedMarkdownFences(
    markdown,
    syntaxInput ? readSelectedDocumentSyntax(syntaxInput, markdown, ["code"]) : undefined,
    { onWork },
  );
  if (fencePolicy)
    for (const fence of fences) {
      const issue = fenceLanguageIssue(fence, fencePolicy);
      if (issue && issue.severity !== "warning") throw Error(`${sourcePath}:${fence.line}: ${issue.detail}`);
    }
  const authored = fences.filter(
    (fence) =>
      fence.lang &&
      !ACTIVE_DSL_FENCES.has(fence.lang) &&
      isSupportedCodeLanguage(fence.lang) &&
      !(fence.lang === "diff" || (fence.lang === "source" && /^(?:before|after)$/iu.test(fence.meta))),
  );
  const gate = commentGateDiagnostics(
    authored.map((fence) => ({
      text: fence.value,
      analysisIdentity: renderedFenceOrigin(fence),
      language: canonicalLanguage(fence.lang),
      meta: fence.meta,
      markdownLine: fence.line,
      verifiedOriginalSource: sourceProofs.get(fence.line),
      sourceBound: boundLines.has(fence.line),
    })),
    { allowUnreasonedCommentSkip, onWork },
  );
  for (const failure of sourceCommentFailures)
    gate.failures.push({
      line: failure.markdownLine,
      language: "source",
      evidence: failure,
      message:
        "原生注释丢失、合并或归属变化：" +
        failure.source +
        " " +
        failure.range +
        "；" +
        failure.missing.map((item) => item.text).join("；"),
    });
  gate.sourceDiagnostics = sourceProofUnverified.map((pending) => ({
    line: pending.markdownLine,
    language: "source",
    evidence: pending,
    status: "unverified",
    message: "源码与原注释保全待核对：" + pending.source + " " + pending.range + "；" + pending.detail,
  }));
  // Unverified provenance disables navigation and is audited separately.
  // Explanation gaps and proven native-comment loss remain blocking failures.
  onCommentGate?.(gate);
  if (enforceComments && gate.failures.length)
    throw Error(
      gate.failures
        .map((item) => `${sourcePath}:${item.line}: [${item.language}] ${item.message}`)
        .join("\n"),
    );
  return {
    gate,
    summary: {
      version: gate.version,
      sourcePolicy: SOURCE_PROOF_POLICY,
      checkedBlocks: gate.checkedBlocks,
      checkedLines: gate.checkedLines,
      bypasses: gate.bypasses,
      sourceProofs: gate.sourceProofs,
      sourceCommentFailures,
      sourceProofUnverified,
      status: gate.failures.length ? "failed" : "mechanical-pass",
      semanticReview: "not-assessed",
      enforced: enforceComments,
      failures: gate.failures.length,
    },
  };
}

/** Preview consumes only completed exact lexical audits. This summary never
 * grants formal admission; frozen-source integrity remains an independent fact. */
export function previewDocumentCode(
  markdown,
  { audit, sourceCommentFailures = [], sourceProofUnverified = [], onCommentGate } = {},
) {
  if (
    audit?.status === "completed" &&
    audit.inputDigest === digest(markdown) &&
    audit.summary?.version === COMMENT_RULE_VERSION &&
    audit.summary?.sourcePolicy === SOURCE_PROOF_POLICY &&
    audit.summary.enforced === false &&
    Array.isArray(audit.gate?.failures)
  ) {
    onCommentGate?.(audit.gate);
    return {
      summary: {
        ...audit.summary,
        enforced: false,
        qualityAudit: "completed",
        status: audit.summary.failures || sourceCommentFailures.length ? "failed" : "mechanical-pass",
        failures: audit.summary.failures + sourceCommentFailures.length,
        sourceCommentFailures,
        sourceProofUnverified,
      },
    };
  }
  return {
    summary: {
      version: COMMENT_RULE_VERSION,
      sourcePolicy: SOURCE_PROOF_POLICY,
      checkedBlocks: 0,
      checkedLines: 0,
      bypasses: [],
      sourceProofs: [],
      sourceCommentFailures,
      sourceProofUnverified,
      status: "pending",
      qualityAudit: audit?.status === "pending" ? "pending" : "unavailable",
      semanticReview: "not-assessed",
      enforced: false,
      failures: 0,
    },
  };
}
