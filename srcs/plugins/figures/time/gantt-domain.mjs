import { parseAnalyticDomain, validateAnalyticIR } from "../metrics/analytic-domain.mjs";
export function parseGanttDomain(body, meta) {
  return parseAnalyticDomain("gantt", body, meta);
}
export function validateGanttIR(value) {
  if (value?.dialect !== "gantt") throw Error("incompatible gantt IR");
  return validateAnalyticIR(value);
}
