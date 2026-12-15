// This module is a verifier identity input in release-domain-proof-loader, even
// when the current publication only looks up a previously produced certificate.
import { auditDeliveredSemanticDomain } from "./delivered-semantic-domain.mjs";
import { proveReaderCatalog } from "../../reader/proofs/reader-catalog-proof.mjs";
import { proveRelationDomain } from "../../publication/inputs/relation-domain-proof.mjs";
/** Same root commits all positive AND negative lookups. Release identity is
 * deliberately outside the proof recipe: attachment to the current emitted
 * static receipt is checked by the release runner. Cross-root subproof reuse
 * requires narrower authenticated selectors, never dropping the root key. */
export async function proveDeliveredDomain({
  memo,
  verifier,
  catalogVerifier = verifier,
  reader,
  input,
  sourceCache,
}) {
  const budget = input.budget ?? 200000;
  const result = await memo.prove({
    kind: "delivered-semantic-domain",
    version: 1,
    verifier,
    inputs: { index: input.index, file: input.file, variant: input.variant ?? "default", budget },
    run: () =>
      auditDeliveredSemanticDomain(reader, {
        ...input,
        budget,
        sourceCache,
        relationProof: (options) => proveRelationDomain({ ...options, memo, verifier }),
        catalogProof: (options) => proveReaderCatalog({ ...options, memo, verifier: catalogVerifier }),
      }),
    accept: (proof) =>
      proof.schema === "DeliveredSemanticDomain/1" &&
      proof.status === "passed-scoped" &&
      proof.index === input.index.hash &&
      proof.file === input.file &&
      (input.variant === undefined || proof.variant === input.variant) &&
      proof.budget === budget &&
      Number.isSafeInteger(proof.work) &&
      proof.work > 0 &&
      proof.work <= budget &&
      proof.complete === false,
  });
  return result;
}
