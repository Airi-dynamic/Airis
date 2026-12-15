import { parseMatrixIR, validateMatrixIR } from "./matrix-ir.mjs";
export { validateMatrixIR };
/** The syntax parser is shared with synchronous tools; the domain boundary
 * captures normalized text and canonical alignment, without presentation. */
export function parseMatrixDomain(body, meta) {
  return parseMatrixIR(body, meta);
}
