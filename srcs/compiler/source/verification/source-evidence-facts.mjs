/** Completed proof facts cross the rendering boundary; proof recipes stay in admission. */
import { keyOf } from "../../storage/content-identity.mjs";
export function sourceExcerptFacts(audit) {
  if (
    !audit ||
    audit.version !== 1 ||
    !/^[a-f0-9]{64}$/u.test(audit.inputDigest ?? "") ||
    !Array.isArray(audit.proofs) ||
    !Array.isArray(audit.sourceCommentFailures) ||
    !Array.isArray(audit.sourceProofUnverified)
  )
    throw Error("Invalid completed source excerpt facts");
  return {
    version: audit.version,
    inputDigest: audit.inputDigest,
    proofs: audit.proofs,
    sourceCommentFailures: audit.sourceCommentFailures,
    sourceProofUnverified: audit.sourceProofUnverified,
  };
}
export function sourceExcerptFactsKey(audit) {
  return keyOf("source-excerpt-facts/1", sourceExcerptFacts(audit));
}
/** Called only after the current exact-input proof was admitted or freshly computed.
 * A stable result digest is never permission to reuse a different verifier's proof. */
export function completedSourceExcerptAudit(audit, { inputDigest, proofKey, algorithm } = {}) {
  if (!audit) return audit;
  const facts = sourceExcerptFacts(audit);
  if (facts.inputDigest !== inputDigest) throw Error("Source excerpt facts do not match admitted Markdown");
  return {
    ...facts,
    key: sourceExcerptFactsKey(facts),
    verification: { algorithm: algorithm ?? null, proofKey: proofKey ?? null },
  };
}
export function sourceRenderFactsKey(sources) {
  return keyOf(
    "source-admission-facts/1",
    sources?.excerptAudit ? sourceExcerptFactsKey(sources.excerptAudit) : null,
    (sources?.diagnostics ?? []).filter((item) => item.reason !== "orphan-reference"),
  );
}
