import {
  CONTEXT_PHASES,
  parsePlainContextPhase,
  validateContextModel,
  validateContextStructure,
} from "./context-model.mjs";
import { compileAnnotatedText, validateAnnotatedText } from "../dsl/syntax/dsl-inline-model.mjs";
import {
  freezeDomainRecord as freeze,
  isDeeplyFrozenRecord as deeplyFrozen,
} from "../domain/domain-record.mjs";
const certified = new WeakSet();
const text = (value, role) => {
  validateAnnotatedText(value);
  if (value.role !== role) throw Error("invalid Context text role");
  return value.source;
};
export function contextBodySource(value) {
  if (
    !value ||
    value.kind !== "markdown" ||
    typeof value.source !== "string" ||
    Object.keys(value).some((key) => !["kind", "source"].includes(key))
  )
    throw Error("invalid deferred Context Markdown");
  return value.source;
}
export function validateContextIR(value) {
  if (certified.has(value)) return value;
  if (!value || value.dialect !== "context" || value.version !== 1) throw Error("invalid Context IR");
  validateContextStructure(value, {
    bodyText: contextBodySource,
    titleText: (value) => text(value, "code"),
    noteText: (value) => text(value, "prose"),
  });
  const order = CONTEXT_PHASES.map((phase) => phase.key).filter((key) => Object.hasOwn(value.phases, key));
  if (
    !Array.isArray(value.phaseOrder) ||
    value.phaseOrder.length !== order.length ||
    value.phaseOrder.some((key, index) => key !== order[index])
  )
    throw Error("Context phase order differs");
  if (!value.plainPhases) throw Error("Context IR requires parsed plain phases");
  if (deeplyFrozen(value)) certified.add(value);
  return value;
}
/** Card ownership order is shared by occurrence planning and source consumers. */
export function* contextCardsInDisplayOrder(model) {
  for (const phase of model.phaseOrder) {
    const semantic = model.semantics?.[phase];
    if (!semantic) {
      yield model.plainPhases[phase];
      continue;
    }
    if (semantic.type === "overview") {
      yield semantic;
      continue;
    }
    yield* semantic.items ?? semantic.cases;
    if (semantic.common) yield semantic.common;
  }
}
export function prepareContextIR(input) {
  if (certified.has(input)) return input;
  if (input?.dialect === "context") {
    validateContextIR(input);
    if (certified.has(input)) return input;
    const captured = freeze(structuredClone(input));
    certified.add(captured);
    return captured;
  }
  validateContextModel(input);
  const model = structuredClone(input);
  const body = (item) => ({
    ...item,
    body: { kind: "markdown", source: item.body },
    sources: item.sources.map((source) => ({
      location: source.location,
      note: compileAnnotatedText(source.note, { role: "prose" }),
    })),
    ...(item.title !== undefined ? { title: compileAnnotatedText(item.title, { role: "code" }) } : {}),
  });
  const semantics = model.semantics
    ? Object.fromEntries(
        Object.entries(model.semantics).map(([key, semantic]) => [
          key,
          semantic.type === "overview"
            ? body(semantic)
            : {
                ...semantic,
                ...(semantic.items ? { items: semantic.items.map(body) } : {}),
                ...(semantic.cases ? { cases: semantic.cases.map(body) } : {}),
                ...(semantic.common ? { common: body(semantic.common) } : {}),
              },
        ]),
      )
    : null;
  const plainPhases = Object.fromEntries(
    Object.entries(model.phases)
      .filter(([key]) => !semantics?.[key])
      .map(([key, source]) => [key, body(model.plainPhases?.[key] ?? parsePlainContextPhase(source, key))]),
  );
  return validateContextIR(
    freeze({
      ...model,
      dialect: "context",
      version: 1,
      phaseOrder: CONTEXT_PHASES.map((phase) => phase.key).filter((key) => Object.hasOwn(model.phases, key)),
      semantics,
      plainPhases,
    }),
  );
}
