import { parseAnalyticDomain, validateAnalyticIR } from "./analytic-domain.mjs";
export function parseQuadrantDomain(body, meta) {
  return parseAnalyticDomain("quadrant", body, meta);
}
export function validateQuadrantIR(value) {
  if (value?.dialect !== "quadrant") throw Error("incompatible quadrant IR");
  return validateAnalyticIR(value);
}
