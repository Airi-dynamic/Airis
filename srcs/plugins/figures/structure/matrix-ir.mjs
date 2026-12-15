import {
  freezeDomainRecord as freeze,
  isDeeplyFrozenRecord as deeplyFrozen,
  copyRelativeRange as range,
  assertRelativeRange as validRange,
} from "../../domain/domain-record.mjs";
import { parseMatrixRecords, validateMatrixModel } from "./matrix.mjs";
import { parseInline } from "../../dsl/syntax/dsl-syntax.mjs";
import { annotationsFromInline } from "../../dsl/syntax/dsl-annotation-model.mjs";
import { compileAnnotatedText, validateAnnotatedText } from "../../dsl/syntax/dsl-inline-model.mjs";

const certified = new WeakSet();
const prepared = new WeakMap();
function label(raw, labels) {
  if (labels.has(raw)) return labels.get(raw);
  const it = parseInline(raw);
  const value = freeze({
    raw,
    text: compileAnnotatedText(it.text),
    result: it.ret ? compileAnnotatedText(it.ret) : null,
    comment: it.note ? compileAnnotatedText(it.note, { role: "comment" }) : null,
    hot: Boolean(it.hot),
    sources: annotationsFromInline(it, { includeNote: false }).sources.map((source) => ({
      location: source.location,
      ...(source.note ? { note: compileAnnotatedText(source.note, { role: "comment" }) } : {}),
    })),
  });
  labels.set(raw, value);
  return value;
}

function prepareRow(row, labels) {
  return {
    head: label(row.head, labels),
    bands: row.bands.map((band) => band.map((text) => (text ? label(text, labels) : null))),
    origin: {
      coordinateSpace: "dsl-body",
      range: range(row.span),
      bands: row.bands.map((_, index) => range(row.bandSpans?.[index])),
    },
  };
}

/** The formal compiler normalizes each finalized syntax row immediately.
 * It does not retain a syntax matrix, transposed cell arrays or a whole-block
 * label cache alongside its IR. The eventual range producer uses this same
 * record grammar; an individual wide row still requires range normalization. */
export function parseMatrixIR(body, meta) {
  const rows = [],
    prose = [],
    proseOrigins = [];
  let header, span;
  for (const record of parseMatrixRecords(body, meta)) {
    if (record.kind === "header") {
      const labels = new Map();
      header = {
        title: record.title,
        corner: label(record.corner, labels),
        columns: record.cols.map((text) => label(text, labels)),
        origin: { corner: range(record.locations.corner), columns: range(record.locations.cols) },
      };
    } else if (record.kind === "row") rows.push(prepareRow(record.row, new Map()));
    else if (record.kind === "prose") {
      prose.push(record.text);
      proseOrigins.push(range(record.span));
    } else span = record.span;
  }
  return validateMatrixIR(
    freeze({
      dialect: "table",
      version: 1,
      title: header.title,
      corner: header.corner,
      columns: header.columns,
      rows,
      prose,
      origin: { coordinateSpace: "dsl-body", range: range(span), ...header.origin, prose: proseOrigins },
    }),
  );
}

/** Runtime decoding checks structure and alignment, never serialized trust flags. */
export function validateMatrixIR(value) {
  if (certified.has(value)) return value;
  const validLabel = (item) => {
    if (
      !item ||
      typeof item.raw !== "string" ||
      typeof item.hot !== "boolean" ||
      !Array.isArray(item.sources)
    )
      throw Error("invalid matrix label");
    validateAnnotatedText(item.text);
    for (const child of [item.result, item.comment]) if (child !== null) validateAnnotatedText(child);
    if (
      item.text.role !== "prose" ||
      (item.result && item.result.role !== "prose") ||
      (item.comment && item.comment.role !== "comment")
    )
      throw Error("invalid matrix text role");
    for (const source of item.sources) {
      if (typeof source.location !== "string" || !source.location) throw Error("invalid matrix source");
      if (source.note !== undefined) validateAnnotatedText(source.note);
      if (source.note && source.note.role !== "comment") throw Error("invalid matrix source note role");
    }
  };
  if (
    !value ||
    value.dialect !== "table" ||
    value.version !== 1 ||
    typeof value.title !== "string" ||
    !value.title.trim() ||
    !Array.isArray(value.columns) ||
    value.columns.length < 1 ||
    !Array.isArray(value.rows) ||
    value.rows.length < 2 ||
    !Array.isArray(value.prose) ||
    !value.prose.every((text) => typeof text === "string")
  )
    throw Error("invalid matrix IR");
  if (
    value.origin?.coordinateSpace !== "dsl-body" ||
    !Array.isArray(value.origin.prose) ||
    value.origin.prose.length !== value.prose.length
  )
    throw Error("invalid matrix origin");
  for (const range of [value.origin.range, value.origin.corner, value.origin.columns, ...value.origin.prose])
    validRange(range);
  validLabel(value.corner);
  value.columns.forEach(validLabel);
  for (const row of value.rows) {
    validLabel(row.head);
    if (!Array.isArray(row.bands) || !row.bands.length) throw Error("invalid matrix bands");
    if (
      row.origin?.coordinateSpace !== "dsl-body" ||
      !Array.isArray(row.origin.bands) ||
      row.origin.bands.length !== row.bands.length
    )
      throw Error("invalid matrix band origins");
    for (const range of [row.origin.range, ...row.origin.bands]) validRange(range);
    for (const band of row.bands) {
      if (!Array.isArray(band) || band.length !== value.columns.length || band.every((item) => item === null))
        throw Error("invalid matrix band width or empty band");
      for (const item of band) if (item !== null) validLabel(item);
    }
    for (let column = 0; column < value.columns.length; column++)
      if (!row.bands.some((band) => band[column] !== null)) throw Error("empty matrix column");
  }
  if (deeplyFrozen(value)) certified.add(value);
  return value;
}

/** Normalize once, before layout. Mutable public syntax values are recaptured;
 * immutable query results may reuse their normalized record across consumers.
 * @returns {import("../compiler/kernel/text.ts").MatrixIR}
 */
export function prepareMatrixIR(syntax) {
  if (certified.has(syntax)) return syntax;
  if (syntax?.dialect === "table") {
    validateMatrixIR(syntax);
    if (certified.has(syntax)) return syntax;
    const captured = freeze(structuredClone(syntax));
    certified.add(captured);
    return captured;
  }
  if (prepared.has(syntax)) return prepared.get(syntax);
  const reusable = deeplyFrozen(syntax);
  validateMatrixModel(syntax);
  const labels = new Map();
  const ir = freeze({
    dialect: "table",
    version: 1,
    title: syntax.title,
    corner: label(syntax.corner, labels),
    columns: syntax.cols.map((text) => label(text, labels)),
    rows: syntax.rows.map((row) => prepareRow(row, labels)),
    prose: [...syntax.proses],
    origin: {
      coordinateSpace: "dsl-body",
      range: range(syntax.span),
      corner: range(syntax.locations?.corner),
      columns: range(syntax.locations?.cols),
      prose: syntax.proses.map((_, index) => range(syntax.locations?.prose?.[index])),
    },
  });
  validateMatrixIR(ir);
  certified.add(ir);
  if (reusable) prepared.set(syntax, ir);
  return ir;
}
