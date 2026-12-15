import { parseChain } from "./chain-model.mjs";
import { prepareChainIR } from "./chain-ir.mjs";
export { validateChainIR } from "./chain-ir.mjs";
export function parseChainDomain(body, meta) {
  return prepareChainIR(parseChain(body, meta));
}
