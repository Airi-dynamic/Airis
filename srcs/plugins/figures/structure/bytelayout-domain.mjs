import { parseBytelayoutIR } from "./bytelayout-ir.mjs";
export { validateBytelayoutIR } from "./bytelayout-ir.mjs";
export function parseBytelayoutDomain(body, meta) {
  return parseBytelayoutIR(body, meta);
}
