import { commentsEnabled, sourcesEnabled } from "../document/title/collection-checks.mjs";
/** Quality belongs to the exact input and verifier, never to a body cache hit.
 * This is a projection of the existing author/source proof records, not a new
 * queue, storage system, or publication gate. */
import { keyOf } from "../storage/content-identity.mjs";
import { COMMENT_RULE_VERSION } from "../../scripts/authoring/comments/code-annotations.mjs";
import { SOURCE_PROOF_POLICY } from "../source/verification/source-proof-policy.mjs";

export const authoredAuditKey = (algorithm, inputDigest) =>
  keyOf("authored-code-audit/1", algorithm, inputDigest);
export function exactAuthoredAudit(audit, { algorithm, inputDigest }) {
  return Boolean(
    algorithm &&
    inputDigest &&
    audit?.status === "completed" &&
    audit.key === authoredAuditKey(algorithm, inputDigest) &&
    audit.inputDigest === inputDigest &&
    audit.summary?.version === COMMENT_RULE_VERSION &&
    audit.summary.sourcePolicy === SOURCE_PROOF_POLICY &&
    audit.summary.enforced === false &&
    Array.isArray(audit.gate?.failures) &&
    audit.summary.failures === audit.gate.failures.length,
  );
}
export function assertAuthoredAudit(audit, expected) {
  if (!exactAuthoredAudit(audit, expected))
    throw Object.assign(Error("精确输入的作者质量检查尚未完成"), { code: "QUALITY_PENDING" });
  if (audit.gate.failures.length)
    throw Error(
      audit.gate.failures
        .map((item) => `${expected.sourcePath ?? "<input>"}:${item.line}: [${item.language}] ${item.message}`)
        .join("\n"),
    );
  return audit;
}
export const documentQualityInput = (inputDigest) => ({ version: 1, inputDigest });
export function neutralDocumentQuality(metadata, inputDigest) {
  return (
    metadata?.qualityInput?.version === 1 &&
    metadata.qualityInput.inputDigest === inputDigest &&
    metadata.inputDigest === inputDigest &&
    !Object.hasOwn(metadata, "commentGate")
  );
}

/** A failed or pending audit is useful preview information, never permission.
 * The caller supplies the current exact algorithm; the persisted body supplies
 * no quality authority. Source navigation evidence is independently keyed. */
export function documentQualityForTask(task, { required = task.commentReview !== "preview" } = {}) {
  required = required && commentsEnabled(task);
  const expected = { algorithm: task.qualityAlgorithm, inputDigest: task.hash, sourcePath: task.sourcePath };
  const author = task.authoredAudit,
    exact = exactAuthoredAudit(author, expected);
  if (required) assertAuthoredAudit(author, expected);
  const excerpt = task.sourceExcerptAudit;
  const source =
    excerpt?.version === 1 &&
    excerpt.inputDigest === task.hash &&
    Array.isArray(excerpt.sourceCommentFailures) &&
    Array.isArray(excerpt.sourceProofUnverified) &&
    Array.isArray(excerpt.proofs)
      ? excerpt
      : null;
  const sourceFailures = source?.sourceCommentFailures ?? [];
  if ((required || (task.commentReview !== "preview" && sourcesEnabled(task))) && sourceFailures.length)
    throw Error(
      sourceFailures
        .map(
          (item) =>
            `${task.sourcePath}:${item.markdownLine}: 原生注释保全检查失败：${item.source} ${item.range}`,
        )
        .join("\n"),
    );
  const summary = {
    ...(exact
      ? author.summary
      : {
          version: COMMENT_RULE_VERSION,
          sourcePolicy: SOURCE_PROOF_POLICY,
          checkedBlocks: 0,
          checkedLines: 0,
          bypasses: [],
          sourceProofs: [],
          failures: 0,
          semanticReview: "not-assessed",
        }),
    qualityAudit: !commentsEnabled(task) ? "disabled" : exact ? "completed" : "pending",
    enforced: required,
    status: !commentsEnabled(task)
      ? "disabled"
      : exact
        ? author.summary.failures || sourceFailures.length
          ? "failed"
          : "mechanical-pass"
        : "pending",
    failures: (exact ? author.summary.failures : 0) + sourceFailures.length,
    sourceCommentFailures: sourceFailures,
    sourceProofUnverified: source?.sourceProofUnverified ?? [],
    sourceProofs: source?.proofs?.map(([line, proof]) => ({ line, ...proof })) ?? [],
  };
  return {
    version: 1,
    inputDigest: task.hash,
    algorithm: task.qualityAlgorithm,
    authorKey: authoredAuditKey(task.qualityAlgorithm, task.hash),
    sourceKey: source?.key ?? null,
    sourceVerification: source?.verification ?? null,
    key: keyOf(
      "document-quality/1",
      task.hash,
      task.qualityAlgorithm,
      exact ? author.key : null,
      source?.key ?? null,
      source?.verification ?? null,
      summary,
    ),
    summary,
  };
}
