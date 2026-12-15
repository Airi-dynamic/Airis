import { validateSwimlaneModel, validateSwimlaneStructure } from "./swimlane.mjs";
import { prepareDslLabel, validateDslLabel } from "../../dsl/syntax/dsl-label-model.mjs";
import { annotationsFromInline } from "../../dsl/syntax/dsl-annotation-model.mjs";
import {
  freezeDomainRecord as freeze,
  isDeeplyFrozenRecord as deeplyFrozen,
} from "../../domain/domain-record.mjs";
const certified = new WeakSet();
function textOptions(scope) {
  return {
    context: ["lane", "structural"].includes(scope) ? "heading" : "tree",
    noteRole: "comment",
    ...(scope === "note" ? { textRole: "comment" } : {}),
    annotationRoles: { noteRole: "prose", sourceNoteRole: "prose" },
  };
}
export function validateSwimlaneIR(model) {
  if (certified.has(model)) return model;
  if (!model || model.dialect !== "sequence" || model.version !== 1 || model.coordinateSpace !== "dsl-body")
    throw Error("invalid swimlane IR");
  validateSwimlaneStructure(model, (item, _dialect, _line, scope) => {
    validateDslLabel(item, { ...textOptions(scope), kinds: ["code", "prose", "cond"] });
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
      throw Error("sequence annotation differs from label sources");
  });
  if (deeplyFrozen(model)) certified.add(model);
  return model;
}
export function prepareSwimlaneIR(value) {
  if (certified.has(value)) return value;
  if (value?.dialect === "sequence") {
    validateSwimlaneIR(value);
    if (certified.has(value)) return value;
    const captured = freeze(structuredClone(value));
    certified.add(captured);
    return captured;
  }
  validateSwimlaneModel(value);
  const model = structuredClone(value);
  const label = (item, scope) => prepareDslLabel(item, textOptions(scope));
  model.lanes = model.lanes.map((lane) => ({ ...lane, name: label(lane.name, "lane") }));
  const events = (entries) =>
    entries.map((event) => {
      if (event.kind === "loop")
        return {
          ...event,
          title: label(event.title, "structural"),
          exit: label(event.exit, "structural"),
          events: events(event.events),
        };
      if (event.kind === "phase") return { ...event, title: label(event.title, "structural") };
      if (["gap", "prose"].includes(event.kind)) return { ...event, label: label(event.label, "structural") };
      return { ...event, item: label(event.item, event.kind) };
    });
  model.events = events(model.events);
  return validateSwimlaneIR(
    freeze({ ...model, dialect: "sequence", version: 1, coordinateSpace: "dsl-body" }),
  );
}
