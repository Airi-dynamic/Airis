import { parseCallchain } from "./callchain.mjs";
import { prepareCallchainIR } from "./callchain-ir.mjs";
export { validateCallchainIR } from "./callchain-ir.mjs";
export function parseCallchainDomain(body, meta) {
  return prepareCallchainIR(parseCallchain(body, meta));
}
