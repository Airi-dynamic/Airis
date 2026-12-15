import { keyOf } from "../../storage/content-identity.mjs";
import { nativeSyntaxIndex } from "../syntax/markdown-syntax.mjs";

/** Read the accepted complete syntax index, including fences inside containers.
 * Its stored nodes are immutable; collecting languages does not materialize a
 * second absolute AST or subscribe to domain records during native lowering. */
export function documentSyntaxDialects(syntax) {
  const index = nativeSyntaxIndex(syntax);
  if (!index) return null;
  const dialects = new Set();
  for (const { block } of index.matching(["code"])) {
    const pending = [block.stored.node];
    while (pending.length) {
      const node = pending.pop();
      if (node.type === "code" && typeof node.lang === "string") dialects.add(node.lang);
      if (node.children) pending.push(...node.children);
    }
  }
  return [...dialects].sort();
}

export function documentImplementationEvidence(document, core, dialects) {
  return core && Array.isArray(dialects) && dialects.every((name) => typeof name === "string")
    ? { version: 1, sourceHash: document.hash, core, dialects }
    : null;
}

/** A previous successful compile names every authored dialect it could dispatch.
 * Changed source or dispatcher bytes use the complete producer until that
 * invocation records its own syntax. Each selected implementation keeps its
 * existing full domain/Web closure, including package and data dependencies. */
export function documentFrontendImplementation(inputs, document, evidence) {
  if (
    !inputs.core ||
    evidence?.version !== 1 ||
    evidence.sourceHash !== document.hash ||
    evidence.core !== inputs.core ||
    !Array.isArray(evidence.dialects) ||
    evidence.dialects.some((name) => typeof name !== "string")
  )
    return inputs.full;
  return keyOf(
    "document-selected-implementations/1",
    inputs.core,
    evidence.dialects.map((name) => [
      name,
      inputs.domain?.["domain." + name] ?? null,
      inputs.web?.["web." + name] ?? null,
    ]),
  );
}
