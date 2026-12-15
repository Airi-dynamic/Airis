/** The deterministic closure validator. Storage layout, concurrency, logging
 * and publication attachment do not participate in this proof's identity. */
import { digest, keyOf } from "../storage/content-identity.mjs";
import { decodeAuditNavigation } from "../semantic/evidence/semantic-audit-reader.mjs";
import { unwrapPayload } from "../../scripts/page/payload-script.mjs";
import { validateRef, navigationResourceRefs } from "./navigation-protocol.mjs";
export function verifyNavigationPayload(payload, ref) {
  validateRef(ref);
  if (digest(payload) !== ref.hash) throw Error("source navigation payload digest differs");
  const value = decodeAuditNavigation(unwrapPayload(payload), ref);
  return { value, children: navigationResourceRefs(value) };
}
export function acceptOwnedClosure(value, ref) {
  return (
    value?.schema === "OwnedNavigationClosure/1" &&
    value.ref &&
    Object.keys(value.ref).length === 3 &&
    value.ref.hash === ref.hash &&
    value.ref.data === ref.data &&
    value.ref.bytes === ref.bytes &&
    value.payload?.hash === ref.hash &&
    Number.isSafeInteger(value.payload.bytes) &&
    value.payload.bytes >= 0 &&
    Array.isArray(value.children)
  );
}
export function ownedClosureResult(ref, payload, children, results, verifier) {
  if (results.length !== children.length) throw Error("unfinished closure children");
  for (const [index, child] of children.entries()) {
    const expected = keyOf("ProofMemo/1", {
      kind: "owned-navigation-closure",
      version: 1,
      verifier,
      inputs: { ref: child },
    });
    if (results[index].key !== expected || !acceptOwnedClosure(results[index].value, child))
      throw Error("child proof belongs to another input");
  }
  return {
    schema: "OwnedNavigationClosure/1",
    ref,
    payload: { hash: ref.hash, bytes: payload.length },
    children: children.map((child, index) => ({ ref: child, proof: results[index].key })),
  };
}
