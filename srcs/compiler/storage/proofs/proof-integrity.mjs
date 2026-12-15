/** Shared integrity failure; no storage policy. */
export class ProofIntegrityError extends Error {
  constructor(message) {
    super(message);
    this.code = "PROOF_INTEGRITY";
  }
}
