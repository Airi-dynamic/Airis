import { parseAnalyticDomain, validateAnalyticIR } from "../metrics/analytic-domain.mjs";
export function parseStructureDomain(body, meta) {
  return parseAnalyticDomain("structure", body, meta);
}
export function validateStructureIR(value) {
  if (value?.dialect !== "structure") throw Error("incompatible structure IR");
  return validateAnalyticIR(value);
}
