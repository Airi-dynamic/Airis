import { parseTimelineIR } from "./timeline-ir.mjs";
export { validateTimelineIR } from "./timeline-ir.mjs";
export function parseTimelineDomain(body, meta) {
  return parseTimelineIR(body, meta);
}
