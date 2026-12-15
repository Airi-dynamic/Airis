import { validateChainModel, validateChainStructure } from "./chain-model.mjs";
import { compileAnnotatedText, validateAnnotatedText } from "../../dsl/syntax/dsl-inline-model.mjs";
import { prepareAnnotationText, validateAnnotationText } from "../../dsl/syntax/dsl-annotation-text.mjs";
import {
  freezeDomainRecord as freeze,
  isDeeplyFrozenRecord as deeplyFrozen,
  assertRelativeRange,
} from "../../domain/domain-record.mjs";
const roles = { noteRole: "prose", sourceNoteRole: "prose" },
  certified = new WeakSet();
const code = (value) => {
  validateAnnotatedText(value);
  if (value.role !== "code") throw Error("invalid chain text role");
  return value.source;
};
export function validateChainIR(model) {
  if (certified.has(model)) return model;
  if (!model || model.dialect !== "flow" || model.version !== 1 || model.coordinateSpace !== "dsl-body")
    throw Error("invalid chain IR");
  validateChainStructure(model, { text: code, annotations: (value) => validateAnnotationText(value, roles) });
  if (code(model.heading) !== "流程图 · " + model.title) throw Error("flow heading differs from title");
  const range = (value) => {
    if (!value) throw Error("missing chain origin");
    assertRelativeRange(value);
    if (value.start.offset < model.span.start.offset || value.end.offset > model.span.end.offset)
      throw Error("flow origin outside body");
  };
  range(model.span);
  if (
    !model.locations ||
    model.locations.paths.length !== model.paths.length ||
    model.locations.prose.length !== model.prose.length
  )
    throw Error("flow origin ownership differs");
  model.locations.prose.forEach(range);
  if ((model.locations.connections?.length ?? 0) !== (model.connections?.length ?? 0))
    throw Error("flow connection origins differ");
  model.locations.connections?.forEach(range);
  model.paths.forEach((path, index) => {
    const origin = model.locations.paths[index];
    range(origin.span);
    for (const field of ["steps", "links", "spans", "breakAfter"]) {
      if (origin[field]?.length !== path[field].length) throw Error("flow origin ownership differs");
      origin[field].forEach(range);
    }
  });
  if (deeplyFrozen(model)) certified.add(model);
  return model;
}
export function prepareChainIR(value) {
  if (certified.has(value)) return value;
  if (value?.dialect === "flow") {
    validateChainIR(value);
    if (certified.has(value)) return value;
    const captured = freeze(structuredClone(value));
    certified.add(captured);
    return captured;
  }
  validateChainModel(value);
  const model = structuredClone(value);
  const label = (item) => ({
    ...item,
    label: compileAnnotatedText(item.label, { role: "code" }),
    annotations: prepareAnnotationText(item.annotations, roles),
  });
  const paths = model.paths.map((path) => ({
    ...label(path),
    steps: path.steps.map(label),
    links: path.links.map(label),
    spans: path.spans.map(label),
  }));
  return validateChainIR(
    freeze({
      ...model,
      dialect: "flow",
      coordinateSpace: "dsl-body",
      heading: compileAnnotatedText("流程图 · " + model.title, { role: "code" }),
      connections: (model.connections ?? []).map(label),
      paths,
    }),
  );
}
/** Browser wire protocol retains its established schema and property order.
 * Semantic text is projected to source spelling, never HTML or author positions. */
export function chainClientPayload(value) {
  const model = prepareChainIR(value);
  const annotations = (value) => ({
    sources: value.sources.map((source) => ({
      location: source.location,
      ...(source.note ? { note: source.note.source } : {}),
    })),
    ...(value.note ? { note: value.note.source } : {}),
  });
  return {
    version: model.version,
    title: model.title,
    paths: model.paths.map((path) => ({
      id: path.id,
      label: path.label.source,
      annotations: annotations(path.annotations),
      steps: path.steps.map((step) => ({
        id: step.id,
        label: step.label.source,
        hot: step.hot,
        annotations: annotations(step.annotations),
        order: step.order,
      })),
      links: path.links.map((link) => ({
        id: link.id,
        arrow: link.arrow,
        kind: link.kind,
        label: link.label.source,
        hot: link.hot,
        annotations: annotations(link.annotations),
        source: link.source,
        target: link.target,
        order: link.order,
      })),
      spans: path.spans.map((span) => ({
        id: span.id,
        start: span.start,
        end: span.end,
        label: span.label.source,
        hot: span.hot,
        annotations: annotations(span.annotations),
        startIndex: span.startIndex,
        endIndex: span.endIndex,
      })),
      breakAfter: path.breakAfter,
    })),
    prose: model.prose,
  };
}
