import { PROFILE_LABELS, validateDiagramModel, validateDiagramStructure } from "./diagram-model.mjs";
import { compileAnnotatedText, validateAnnotatedText } from "../../dsl/syntax/dsl-inline-model.mjs";
import { prepareAnnotationText, validateAnnotationText } from "../../dsl/syntax/dsl-annotation-text.mjs";
import {
  freezeDomainRecord as freeze,
  isDeeplyFrozenRecord as deeplyFrozen,
  assertRelativeRange,
} from "../../domain/domain-record.mjs";
const certified = new WeakSet(),
  roles = { noteRole: "prose", sourceNoteRole: "prose" };
const relationSource = (attributes) =>
  [
    attributes.guard && "条件: " + (attributes.guard.source ?? attributes.guard),
    attributes.effect && "动作: " + (attributes.effect.source ?? attributes.effect),
  ]
    .filter(Boolean)
    .join("；");
const text = (value, role) => {
  validateAnnotatedText(value);
  if (value.role !== role) throw Error("invalid diagram text role");
  return value.source;
};
export function validateDiagramIR(model) {
  if (certified.has(model)) return model;
  if (!model || model.dialect !== "diagram" || model.version !== 1 || model.coordinateSpace !== "dsl-body")
    throw Error("invalid diagram IR");
  validateDiagramStructure(model, { text, annotations: (value) => validateAnnotationText(value, roles) });
  if (text(model.heading, "code") !== PROFILE_LABELS[model.profile] + " · " + model.title)
    throw Error("diagram heading differs from title");
  for (const edge of model.edges)
    if (text(edge.relationText, "prose") !== relationSource(edge.attributes))
      throw Error("diagram relation explanation differs from attributes");
  if (!model.span || !model.locations) throw Error("missing diagram origins");
  assertRelativeRange(model.span);
  for (const field of ["nodes", "groups", "edges"]) {
    if (model.locations[field]?.length !== model[field].length)
      throw Error("diagram origin ownership differs");
    model.locations[field].forEach((range, index) => {
      if (range === null && field === "nodes" && model.nodes[index].pseudo) return;
      if (!range) throw Error("missing authored diagram origin");
      assertRelativeRange(range);
      if (range.start.offset < model.span.start.offset || range.end.offset > model.span.end.offset)
        throw Error("diagram origin outside body");
    });
  }
  if (deeplyFrozen(model)) certified.add(model);
  return model;
}
export function prepareDiagramIR(value) {
  if (certified.has(value)) return value;
  if (value?.dialect === "diagram") {
    validateDiagramIR(value);
    if (certified.has(value)) return value;
    const captured = freeze(structuredClone(value));
    certified.add(captured);
    return captured;
  }
  validateDiagramModel(value);
  const model = structuredClone(value),
    code = (value) => compileAnnotatedText(value, { role: "code" });
  const attributes = (value) => ({
    ...prepareAnnotationText(value, roles),
    ...(value.port !== undefined ? { port: value.port } : {}),
    ...(value.shape !== undefined ? { shape: value.shape } : {}),
    ...(value.color !== undefined ? { color: value.color } : {}),
    ...(value.guard !== undefined ? { guard: code(value.guard) } : {}),
    ...(value.effect !== undefined ? { effect: code(value.effect) } : {}),
  });
  const nodes = model.nodes.map((node) => ({
    ...node,
    label: code(node.label),
    attributes: attributes(node.attributes),
    ...(node.details
      ? { details: node.details.map((value) => compileAnnotatedText(value, { role: "prose" })) }
      : {}),
  }));
  const edges = model.edges.map((edge) => ({
    ...edge,
    label: code(edge.label),
    attributes: attributes(edge.attributes),
    relationText: compileAnnotatedText(relationSource(edge.attributes), { role: "prose" }),
  }));
  const groups = model.groups.map((group) => ({
    ...group,
    label: code(group.label),
    ...(group.attributes ? { attributes: attributes(group.attributes) } : {}),
  }));
  return validateDiagramIR(
    freeze({
      ...model,
      dialect: "diagram",
      version: 1,
      coordinateSpace: "dsl-body",
      heading: code(PROFILE_LABELS[model.profile] + " · " + model.title),
      nodes,
      edges,
      groups,
    }),
  );
}
