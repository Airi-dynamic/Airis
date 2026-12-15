import { parseAnalyticDomain, validateAnalyticIR } from "../metrics/analytic-domain.mjs";
export function parseEventmodelDomain(body, meta) {
  return parseAnalyticDomain("eventmodel", body, meta);
}
export function validateEventmodelIR(value) {
  if (value?.dialect !== "eventmodel") throw Error("incompatible eventmodel IR");
  return validateAnalyticIR(value);
}
