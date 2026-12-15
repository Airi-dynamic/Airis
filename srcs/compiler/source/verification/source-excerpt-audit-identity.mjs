import { keyOf } from "../../storage/content-identity.mjs";

/** Rendering consumes completed source facts, including identities and
 * diagnostics. The proof key and verification recipe belong to current
 * admission and quality receipts; this identity never replaces running the
 * current verifier. Keep all other unknown fields so changed evidence still
 * invalidates rendering caches. */
export function sourceExcerptAuditIdentity(audit) {
  if (audit == null) return null;
  const { key: _executionKey, verification: _verification, ...evidence } = audit;
  return keyOf("source-excerpt-audit/1", evidence);
}
