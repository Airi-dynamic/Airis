import {
  parseTimelineRecords,
  parseTimelineProseRow,
  validateTimelineModel,
  validateTimelineStructure,
} from "./timeline.mjs";
import { prepareDslLabel, validateDslLabel } from "../../dsl/syntax/dsl-label-model.mjs";
import { compileAnnotatedText, validateAnnotatedText } from "../../dsl/syntax/dsl-inline-model.mjs";
import { annotationsFromInline } from "../../dsl/syntax/dsl-annotation-model.mjs";
import {
  freezeDomainRecord as freeze,
  isDeeplyFrozenRecord as deeplyFrozen,
} from "../../domain/domain-record.mjs";
const certified = new WeakSet();
function textOptions(mode, scope, kind) {
  if (scope === "lane") return { context: "heading", noteRole: "comment" };
  return {
    textRole:
      scope === "phase" || scope === "prose"
        ? "prose"
        : mode === "single" && scope === "event"
          ? "code"
          : kind === "code"
            ? "code"
            : "prose",
  };
}
function validateLabel(item, mode, scope) {
  validateDslLabel(item, { ...textOptions(mode, scope, item.kind), kinds: ["code", "prose", "cond"] });
  const expected = annotationsFromInline({ tags: item.tags, note: item.note?.source ?? "" });
  if (
    expected.note !== item.annotations.note?.source ||
    expected.sources.length !== item.annotations.sources.length ||
    expected.sources.some(
      (source, index) =>
        source.location !== item.annotations.sources[index].location ||
        item.annotations.sources[index].note !== undefined,
    )
  )
    throw Error("chronology annotation differs from label sources");
}
export function validateTimelineIR(model) {
  if (certified.has(model)) return model;
  if (!model || model.dialect !== "chronology" || model.version !== 1 || model.coordinateSpace !== "dsl-body")
    throw Error("invalid timeline IR");
  validateTimelineStructure(model, (item, _dialect, _line, scope) => validateLabel(item, model.mode, scope));
  const label = (entry) => {
    validateAnnotatedText(entry.labelText);
    if (entry.labelText.role !== "prose" || entry.labelText.source !== entry.label)
      throw Error("chronology label projection differs from its source");
  };
  model.lanes.forEach(label);
  for (const row of model.rows) if (row.type === "event") label(row);
  if (deeplyFrozen(model)) certified.add(model);
  return model;
}
/** The source record producer and the legacy structuredClone boundary each
 * transfer exclusive ownership here. Normalize that tree in place instead of
 * retaining another complete syntax/detail copy during domain preparation. */
function prepareOwnedRow(row, mode) {
  const prepare = (item, scope) => prepareDslLabel(item, textOptions(mode, scope, item.kind));
  row.it = prepare(row.it, row.type);
  const pending = [{ owner: row, index: 0 }];
  while (pending.length) {
    const current = pending.at(-1);
    if (current.index === current.owner.children.length) {
      // Completed children own the existing freeze receipt, so freezing the
      // parent does not recursively revisit the complete detail branch.
      if (current.owner === row && row.type === "event") row.labelText = compileAnnotatedText(row.label);
      freeze(current.owner);
      pending.pop();
      continue;
    }
    const child = current.owner.children[current.index++];
    child.item = prepare(child.item, "detail");
    pending.push({ owner: child, index: 0 });
  }
  return row;
}
function prepareLane(lane, mode) {
  return {
    ...lane,
    item: prepareDslLabel(lane.item, textOptions(mode, "lane", lane.item.kind)),
    labelText: compileAnnotatedText(lane.label),
  };
}
/** The formal domain boundary consumes one finalized root at a time, without
 * retaining a full syntax timeline or cloning it before normalization. */
export function parseTimelineIR(body, meta) {
  const rows = [],
    tail = [],
    proseSpans = [];
  let header, lanes, span;
  for (const record of parseTimelineRecords(body, meta)) {
    if (record.kind === "header") {
      header = record;
      lanes = record.lanes.map((lane) => prepareLane(lane, record.mode));
    } else if (record.kind === "prose") {
      tail.push(record.text);
      proseSpans.push(record.span);
    } else if (record.kind === "row") {
      for (let index = 0; index < tail.length; index++)
        rows.push(
          prepareOwnedRow(parseTimelineProseRow(tail[index], proseSpans[index], header.mode), header.mode),
        );
      tail.length = proseSpans.length = 0;
      rows.push(prepareOwnedRow(record.row, header.mode));
    } else span = record.span;
  }
  return validateTimelineIR(
    freeze({
      kind: "chronology",
      mode: header.mode,
      title: header.title,
      lanes,
      rows,
      tail,
      proseSpans,
      span,
      dialect: "chronology",
      version: 1,
      coordinateSpace: "dsl-body",
    }),
  );
}
export function prepareTimelineIR(value) {
  if (certified.has(value)) return value;
  if (value?.dialect === "chronology") {
    validateTimelineIR(value);
    if (certified.has(value)) return value;
    const captured = freeze(structuredClone(value));
    certified.add(captured);
    return captured;
  }
  validateTimelineModel(value);
  const model = structuredClone(value);
  model.lanes = model.lanes.map((lane) => prepareLane(lane, model.mode));
  model.rows = model.rows.map((row) => prepareOwnedRow(row, model.mode));
  return validateTimelineIR(
    freeze({ ...model, dialect: "chronology", version: 1, coordinateSpace: "dsl-body" }),
  );
}
