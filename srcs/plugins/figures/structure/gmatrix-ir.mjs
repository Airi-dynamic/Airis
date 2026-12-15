import { validateGmatrixModel, validateGmatrixStructure } from "./gmatrix-model.mjs";
import { compileAnnotatedText, validateAnnotatedText } from "../../dsl/syntax/dsl-inline-model.mjs";
import { prepareAnnotationText, validateAnnotationText } from "../../dsl/syntax/dsl-annotation-text.mjs";
import {
  freezeDomainRecord,
  isDeeplyFrozenRecord,
  copyRelativeRange,
  assertRelativeOrigin,
} from "../../domain/domain-record.mjs";

const certified = new WeakSet();
const origin = (range) => ({ coordinateSpace: "dsl-body", range: copyRelativeRange(range) });
const text = (value, role) => compileAnnotatedText(value, { role });
export function validateGmatrixIR(model) {
  if (certified.has(model)) return model;
  if (!model || model.dialect !== "mathmatrix" || model.version !== 1) throw Error("invalid gmatrix IR");
  const checkText = (value, role) => {
    validateAnnotatedText(value);
    if (value.role !== role) throw Error("invalid gmatrix text role");
    return value.source;
  };
  validateGmatrixStructure(model, {
    text: checkText,
    annotation: (value) => validateAnnotationText(value, { sourceNoteRole: "prose" }),
    prose: (value) => value.prose,
  });
  assertRelativeOrigin(model.origin);
  for (const item of model.flow) {
    assertRelativeOrigin(item.origin);
    if (item.kind === "op") continue;
    if (checkText(item.name, "code") !== item.id) throw Error("mathmatrix name and identity disagree");
    item.rows.forEach((row) => assertRelativeOrigin(row.origin));
  }
  if (isDeeplyFrozenRecord(model)) certified.add(model);
  return model;
}
export function prepareGmatrixIR(value) {
  if (certified.has(value)) return value;
  if (value?.dialect === "mathmatrix") {
    validateGmatrixIR(value);
    if (certified.has(value)) return value;
    const owned = freezeDomainRecord(structuredClone(value));
    certified.add(owned);
    return owned;
  }
  validateGmatrixModel(value);
  return validateGmatrixIR(
    freezeDomainRecord({
      dialect: "mathmatrix",
      version: 1,
      title: value.title,
      origin: origin(value.span),
      flow: value.flow.map((item) =>
        item.kind === "op"
          ? {
              kind: "op",
              glyph: item.glyph,
              origin: origin(item.span),
            }
          : {
              kind: "mat",
              id: item.id,
              name: text(item.id, "code"),
              label: text(item.label, "code"),
              shape: { ...item.shape, text: text(item.shape.text, "code") },
              annotations: prepareAnnotationText(item.annotations, { sourceNoteRole: "prose" }),
              origin: origin(item.span),
              rows: item.rows.map((row) => ({
                cells: row.cells.map((cell) => text(cell, "code")),
                meaning: text(row.meaning, "prose"),
                hot: row.hot,
                annotations: prepareAnnotationText(row.annotations, { sourceNoteRole: "prose" }),
                origin: origin(row.span),
              })),
            },
      ),
      prose: [...value.proses],
    }),
  );
}
