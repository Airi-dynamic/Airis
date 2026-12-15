import { parseOwnership } from "./ownership.mjs";
import { prepareOwnershipIR } from "./ownership-ir.mjs";
export { validateOwnershipIR } from "./ownership-ir.mjs";
export function parseOwnershipDomain(body, meta) {
  return prepareOwnershipIR(parseOwnership(body, meta));
}
