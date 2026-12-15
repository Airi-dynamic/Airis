import { canonical } from "../../../src/shared/canonical.mjs";
import {
  validateBytelayoutModel,
  validateBytelayoutStructure,
  parseBytelayoutRecords,
  consumeBytelayoutRecords,
  bytelayoutFields,
} from "./bytelayout.mjs";
import { prepareDslLabel, validateDslLabel } from "../../dsl/syntax/dsl-label-model.mjs";
import { compileAnnotatedText, validateAnnotatedText } from "../../dsl/syntax/dsl-inline-model.mjs";
import {
  freezeDomainRecord as freeze,
  isDeeplyFrozenRecord as deeplyFrozen,
  assertRelativeRange,
} from "../../domain/domain-record.mjs";
const certified = new WeakSet();
const roles = {
  textRole: "code",
  noteRole: "comment",
  kinds: ["code", "prose", "cond", "unwind", "band", "wave"],
};
const text = (value, role) => {
  validateAnnotatedText(value);
  if (value.role !== role) throw Error("invalid bytelayout text role");
  return value.source;
};

/** Normalize source records directly, with no complete syntax model and
 * structuredClone alongside the final IR. Full-model consumers still own one
 * IR; paged consumers can use the same field/parent records and source spans. */
export function parseBytelayoutIR(body, meta) {
  const code = (value) => compileAnnotatedText(value, { role: "code" }),
    model = consumeBytelayoutRecords(parseBytelayoutRecords(body, meta), {
      label: (value) => prepareDslLabel(value, roles),
      prose: (value) => compileAnnotatedText(value, { role: "prose" }),
      compose: (value) => ({
        ...value,
        refText: value.refs.map(code),
        targetText: code(value.name + "[" + (value.bits - 1) + ":0]"),
      }),
    });
  for (const key of Object.keys(model)) if (model[key] === undefined) delete model[key];
  return validateBytelayoutIR(
    freeze({
      ...model,
      dialect: "bytelayout",
      version: 1,
      coordinateSpace: "dsl-body",
      heading: code("布局 · " + model.title),
    }),
  );
}
export function validateBytelayoutIR(model) {
  if (certified.has(model)) return model;
  if (!model || model.dialect !== "bytelayout" || model.version !== 1 || model.coordinateSpace !== "dsl-body")
    throw Error("invalid bytelayout IR");
  validateBytelayoutStructure(model, { text, inline: (value) => validateDslLabel(value, roles) });
  if (text(model.heading, "code") !== "布局 · " + model.title) throw Error("bytelayout heading differs");
  text(model.abi, "prose");
  if (!model.span || !model.totalSpan) throw Error("missing bytelayout origins");
  assertRelativeRange(model.span);
  const range = (value, line) => {
    if (!value) throw Error("missing bytelayout field origin");
    assertRelativeRange(value);
    if (
      value.start.offset < model.span.start.offset ||
      value.end.offset > model.span.end.offset ||
      (line !== undefined && value.start.line !== line)
    )
      throw Error("invalid bytelayout field origin");
  };
  range(model.totalSpan, model.totalLine);
  if (!Array.isArray(model.proseSpans) || model.proseSpans.length !== model.proses.length)
    throw Error("bytelayout prose origins differ");
  model.proseSpans.forEach((value) => range(value));
  // Syntax spelling and its interpreted label are one fact, not independently
  // editable caches. This runs only at construction/external decode boundaries.
  const label = (value, source) => {
    const expected = prepareDslLabel(source, roles);
    if (canonical(value) !== canonical(expected)) throw Error("bytelayout label differs from source");
  };
  label(model.totalItem, model.totalDetail);
  if (model.mode === "bytes")
    for (const group of model.groups) {
      text(group.label, "prose");
      if (group.line) range(group.span, group.line);
      else if (group.span !== null) throw Error("implicit byte group owns no authored line");
    }
  else if (model.mode === "packed") for (const unit of model.units) range(unit.span, unit.line);
  for (const field of bytelayoutFields(model)) {
    range(field.span, field.line);
    label(field.item, field.raw);
  }
  for (const compose of model.composes ?? []) {
    range(compose.span, compose.line);
    label(compose.item, compose.detail);
    if (
      text(compose.targetText, "code") !== compose.name + "[" + (compose.bits - 1) + ":0]" ||
      compose.refText?.length !== compose.refs.length ||
      compose.refText.some((value, i) => text(value, "code") !== compose.refs[i])
    )
      throw Error("bytelayout compose labels differ from references");
  }
  if (deeplyFrozen(model)) certified.add(model);
  return model;
}
export function prepareBytelayoutIR(value) {
  if (certified.has(value)) return value;
  if (value?.dialect === "bytelayout") {
    validateBytelayoutIR(value);
    if (certified.has(value)) return value;
    const captured = freeze(structuredClone(value));
    certified.add(captured);
    return captured;
  }
  validateBytelayoutModel(value);
  const model = structuredClone(value);
  for (const key of Object.keys(model)) if (model[key] === undefined) delete model[key];
  const field = (value) => ({ ...value, item: prepareDslLabel(value.item, roles) });
  const prose = (value) => compileAnnotatedText(value, { role: "prose" });
  const code = (value) => compileAnnotatedText(value, { role: "code" });
  return validateBytelayoutIR(
    freeze({
      ...model,
      dialect: "bytelayout",
      version: 1,
      coordinateSpace: "dsl-body",
      heading: code("布局 · " + model.title),
      abi: prose(model.abi),
      totalItem: prepareDslLabel(model.totalItem, roles),
      ...(model.groups
        ? {
            groups: model.groups.map((group) => ({
              ...group,
              label: prose(group.label),
              fields: group.fields.map(field),
            })),
          }
        : {}),
      ...(model.bits ? { bits: model.bits.map(field) } : {}),
      ...(model.units
        ? { units: model.units.map((unit) => ({ ...unit, parts: unit.parts.map(field) })) }
        : {}),
      ...(model.composes
        ? {
            composes: model.composes.map((compose) => ({
              ...compose,
              item: prepareDslLabel(compose.item, roles),
              refText: compose.refs.map(code),
              targetText: code(compose.name + "[" + (compose.bits - 1) + ":0]"),
            })),
          }
        : {}),
    }),
  );
}
