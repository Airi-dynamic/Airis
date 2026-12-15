import { parseDiagram } from "./diagram-model.mjs";
import { prepareDiagramIR } from "./diagram-ir.mjs";
export { validateDiagramIR } from "./diagram-ir.mjs";
export function parseDiagramDomain(body, meta) {
  return prepareDiagramIR(parseDiagram(body, meta));
}
