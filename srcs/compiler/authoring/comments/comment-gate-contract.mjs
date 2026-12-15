import { COMMENT_RULE_VERSION } from "../../../scripts/authoring/comments/code-annotations.mjs";
import { SOURCE_PROOF_POLICY } from "../../source/verification/source-proof-policy.mjs";

// Preview may display failed material, but its receipt never proves a formal build.
export function commentReviewIdentity(mode) {
  return {
    version: COMMENT_RULE_VERSION,
    sourcePolicy: SOURCE_PROOF_POLICY,
    mode: mode === "preview" ? "preview" : "strict",
    ...(mode === "preview" ? { audit: "deferred/1" } : {}),
  };
}

export function validCommentGate(gate, mode) {
  return (
    gate?.version === COMMENT_RULE_VERSION &&
    gate.sourcePolicy === SOURCE_PROOF_POLICY &&
    Number.isSafeInteger(gate.failures) &&
    gate.failures >= 0 &&
    Array.isArray(gate.sourceCommentFailures) &&
    Array.isArray(gate.sourceProofUnverified) &&
    (mode === "preview" ||
      (gate.enforced === true && gate.failures === 0 && gate.sourceCommentFailures.length === 0))
  );
}
