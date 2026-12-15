import { parseGmatrix } from "./gmatrix-model.mjs";
import { prepareGmatrixIR } from "./gmatrix-ir.mjs";
export { validateGmatrixIR } from "./gmatrix-ir.mjs";
export function parseGmatrixDomain(body, meta) {
  return prepareGmatrixIR(parseGmatrix(body, meta));
}
