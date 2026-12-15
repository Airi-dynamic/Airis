import { parseSwimlane } from "./swimlane.mjs";
import { prepareSwimlaneIR } from "./swimlane-ir.mjs";
export { validateSwimlaneIR } from "./swimlane-ir.mjs";
export function parseSwimlaneDomain(body, meta) {
  return prepareSwimlaneIR(parseSwimlane(body, meta));
}
