import { parseGauge } from "./gauge.mjs";
import { prepareGaugeIR } from "./gauge-ir.mjs";
export { validateGaugeIR } from "./gauge-ir.mjs";
export function parseGaugeDomain(body, meta) {
  return prepareGaugeIR(parseGauge(body, meta));
}
