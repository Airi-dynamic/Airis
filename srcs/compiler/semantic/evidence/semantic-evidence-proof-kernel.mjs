/** A completed semantic-report check owns the original report bytes. The
 * current root still has to select this exact snapshot/request/context/report.
 * No source coverage, graph closure or native answer equivalence is inferred. */
import { canonical, keyOf } from "../../storage/content-identity.mjs";
import { semanticValidation } from "../../symbols/semantic-validation-record.mjs";
export const SEMANTIC_EVIDENCE_PROOF_KIND = "owned-semantic-evidence-report";
export const evidenceCoreIndex = (inputs) => ({
  project: "retained-semantic-evidence",
  snapshot: inputs.snapshot,
  request: inputs.request,
  coverage: { native: { status: "complete" } },
  validation: semanticValidation(inputs.snapshot, inputs.request, [inputs.evidence]),
});
export function semanticEvidenceRecipe(inputs, verifier) {
  const validation = keyOf(evidenceCoreIndex(inputs).validation);
  return {
    kind: SEMANTIC_EVIDENCE_PROOF_KIND,
    verifier,
    inputs,
    accept: (value) =>
      value?.schema === "OwnedSemanticEvidenceReport/1" &&
      value.validation === validation &&
      value.report?.hash === inputs.evidence.report &&
      Number.isSafeInteger(value.report.bytes) &&
      value.report.bytes > 0,
  };
}

export function semanticIndexDeclaration(index) {
  return structuredClone(
    Object.fromEntries(
      [
        "project",
        "abi",
        "snapshot",
        "request",
        "coverage",
        "validation",
        "inventory",
        "variants",
        "contextContract",
        "contextRequests",
      ]
        .filter((key) => Object.hasOwn(index, key))
        .map((key) => [key, index[key]]),
    ),
  );
}
export const sameSemanticEvidence = (left, right) =>
  canonical(left.map((row) => canonical(row)).sort()) ===
  canonical(right.map((row) => canonical(row)).sort());
