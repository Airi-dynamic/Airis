import { parseAnalyticDomain, validateAnalyticIR } from "../metrics/analytic-domain.mjs";
export function parseTimingDomain(body, meta) {
  return parseAnalyticDomain("intervals", body, meta);
}
export function validateTimingIR(value) {
  if (value?.dialect !== "intervals") throw Error("incompatible timing IR");
  return validateAnalyticIR(value);
}
