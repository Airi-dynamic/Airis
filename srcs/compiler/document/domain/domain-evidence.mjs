// Occurrence-local Pass proofs do not enter AST data, cache payloads or worker wire formats.
const evidence = new WeakMap();
export const domainEvidence = (node) => evidence.get(node);
export function recordDomainEvidence(node, input) {
  evidence.set(node, input);
}
