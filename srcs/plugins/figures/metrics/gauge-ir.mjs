import {
  freezeDomainRecord as freeze,
  isDeeplyFrozenRecord as deeplyFrozen,
  copyRelativeRange as range,
  assertRelativeOrigin as checkOrigin,
  assertRelativeRange as checkRange,
} from "../../domain/domain-record.mjs";
import { validateGaugeGeometry, validateGaugeModel } from "./gauge.mjs";
import { parseInline } from "../../dsl/syntax/dsl-syntax.mjs";
import { protectDslInlineCode } from "../../dsl/syntax/dsl-code-spans.mjs";
import { prepareDslLabel, validateDslLabel } from "../../dsl/syntax/dsl-label-model.mjs";
import { compileAnnotatedText, validateAnnotatedText } from "../../dsl/syntax/dsl-inline-model.mjs";

const certified = new WeakSet();
const origin = (value) => ({ coordinateSpace: "dsl-body", range: range(value) });
function label(entry, typed) {
  const item = parseInline(entry.label);
  item.hot ||= entry.important;
  if (typed) {
    const protectedCode = protectDslInlineCode(item.text);
    const match = /\s->\s+(.+)$/u.exec(protectedCode.text);
    if (match) {
      item.type = protectedCode.restore(match[1].trim());
      item.text = protectedCode.restore(protectedCode.text.slice(0, match.index).trimEnd());
    }
  }
  return prepareDslLabel(item, { context: "prose" });
}
export function validateGaugeIR(model) {
  if (certified.has(model)) return model;
  if (!model || model.dialect !== "scale" || model.version !== 1) throw Error("invalid gauge IR");
  validateGaugeGeometry(model);
  validateAnnotatedText(model.axis);
  if (model.axis.role !== "prose" || !model.axis.source) throw Error("invalid gauge axis");
  checkOrigin(model.origin);
  for (const field of ["axis", "domain", "scale"]) checkRange(model.origin[field]);
  if (!Array.isArray(model.origin.prose) || model.origin.prose.length !== model.prose.length)
    throw Error("invalid gauge prose origins");
  model.origin.prose.forEach(checkRange);
  for (const item of [...model.items, ...model.spans]) {
    checkOrigin(item.origin);
    validateDslLabel(item.label, { context: "prose" });
  }
  if (deeplyFrozen(model)) certified.add(model);
  return model;
}
export function prepareGaugeIR(syntax) {
  if (certified.has(syntax)) return syntax;
  if (syntax?.dialect === "scale") {
    validateGaugeIR(syntax);
    if (certified.has(syntax)) return syntax;
    const captured = freeze(structuredClone(syntax));
    certified.add(captured);
    return captured;
  }
  validateGaugeModel(syntax);
  const model = freeze({
    dialect: "scale",
    version: 1,
    title: syntax.title,
    axis: compileAnnotatedText(syntax.axis),
    domain: { ...syntax.domain },
    scale: syntax.scale,
    items: syntax.items.map((item) => ({
      kind: item.kind,
      value: item.value,
      valueText: item.valueText,
      label: label(item, true),
      origin: origin(item.span),
    })),
    spans: syntax.spans.map((item) => ({
      start: item.start,
      end: item.end,
      startText: item.startText,
      endText: item.endText,
      label: label(item, false),
      origin: origin(item.span),
    })),
    prose: [...syntax.prose],
    origin: {
      ...origin(syntax.span),
      axis: range(syntax.locations?.axis),
      domain: range(syntax.locations?.domain),
      scale: range(syntax.locations?.scale),
      prose: syntax.prose.map((_, index) => range(syntax.locations?.prose?.[index])),
    },
  });
  return validateGaugeIR(model);
}
