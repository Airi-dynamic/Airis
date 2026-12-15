import { parseAnalyticDomain, validateAnalyticIR } from "../metrics/analytic-domain.mjs";
export function parseFishboneDomain(body, meta) {
  return parseAnalyticDomain("fishbone", body, meta);
}
export function validateFishboneIR(value) {
  if (value?.dialect !== "fishbone") throw Error("incompatible fishbone IR");
  return validateAnalyticIR(value);
}
