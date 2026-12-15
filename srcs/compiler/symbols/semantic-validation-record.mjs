/** The evidence record shared by the collection proof and the publication verifier. */
export const SEMANTIC_VALIDATION_VERSION = 1;

export function semanticValidation(snapshot, request, evidence) {
  return { version: SEMANTIC_VALIDATION_VERSION, status: "passed", snapshot, request, evidence };
}
