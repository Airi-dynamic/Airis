import { parseFiletreeIR } from "./filetree-ir.mjs";
export { validateFiletreeIR } from "./filetree-ir.mjs";
export function parseFiletreeDomain(body, meta) {
  return parseFiletreeIR(body, meta);
}
