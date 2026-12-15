import {
  freezeDomainRecord as freeze,
  isDeeplyFrozenRecord as deeplyFrozen,
  copyRelativeRange as range,
  assertRelativeOrigin as checkOrigin,
} from "../../domain/domain-record.mjs";
import { OWN_KINDS, validateOwnershipModel } from "./ownership.mjs";
import { prepareDslLabel, validateDslLabel } from "../../dsl/syntax/dsl-label-model.mjs";
import { compileAnnotatedText, validateAnnotatedText } from "../../dsl/syntax/dsl-inline-model.mjs";

const certified = new WeakSet();
const origin = (value) => ({ coordinateSpace: "dsl-body", range: range(value) });
/** Endpoints are checked against the complete forest, not a renderer's DOM. */
export function validateOwnershipIR(model) {
  if (certified.has(model)) return model;
  if (
    !model ||
    model.dialect !== "ownership" ||
    model.version !== 1 ||
    typeof model.title !== "string" ||
    !model.title.trim() ||
    !Array.isArray(model.trees) ||
    !model.trees.length ||
    !Array.isArray(model.links) ||
    !Array.isArray(model.proses) ||
    !model.proses.every((text) => typeof text === "string") ||
    !Array.isArray(model.proseOrigins) ||
    model.proseOrigins.length !== model.proses.length
  )
    throw Error("invalid ownership IR");
  checkOrigin(model.origin);
  model.proseOrigins.forEach(checkOrigin);
  validateDslLabel(model.heading, { context: "heading" });
  const anchors = new Set(),
    visiting = new Set();
  const visit = (entries) => {
    if (!Array.isArray(entries) || visiting.has(entries)) throw Error("invalid ownership children");
    visiting.add(entries);
    for (const entry of entries) {
      if (!entry || !Object.hasOwn(OWN_KINDS, entry.kind)) throw Error("invalid ownership kind");
      checkOrigin(entry.origin);
      validateDslLabel(entry.item);
      if (entry.item.anchor) {
        if (anchors.has(entry.item.anchor)) throw Error("duplicate ownership endpoint");
        anchors.add(entry.item.anchor);
      }
      visit(entry.children);
    }
    visiting.delete(entries);
  };
  for (const tree of model.trees) {
    checkOrigin(tree.origin);
    validateDslLabel(tree.title, { context: "heading" });
    if (!Array.isArray(tree.entries) || !tree.entries.length) throw Error("empty ownership tree");
    visit(tree.entries);
  }
  for (const edge of model.links) {
    checkOrigin(edge.origin);
    if (
      !["s", "r", "d", "b"].includes(edge.kind) ||
      !anchors.has(edge.from) ||
      !anchors.has(edge.to) ||
      typeof edge.hot !== "boolean"
    )
      throw Error("invalid ownership relationship");
    for (const [field, role] of [
      ["label", "prose"],
      ["result", "prose"],
      ["comment", "comment"],
    ]) {
      validateAnnotatedText(edge[field]);
      if (edge[field].role !== role) throw Error("invalid ownership edge text role");
    }
    for (const field of ["sources", "files", "locs"])
      if (!Array.isArray(edge[field]) || !edge[field].every((text) => typeof text === "string"))
        throw Error("invalid ownership edge source");
  }
  if (deeplyFrozen(model)) certified.add(model);
  return model;
}

/** Capture mutable syntax once; certified query values remain immutable and
 * shareable. Wire values must pass all invariants before certification. */
export function prepareOwnershipIR(syntax) {
  if (certified.has(syntax)) return syntax;
  if (syntax?.dialect === "ownership") {
    validateOwnershipIR(syntax);
    if (certified.has(syntax)) return syntax;
    const captured = freeze(structuredClone(syntax));
    certified.add(captured);
    return captured;
  }
  validateOwnershipModel(syntax);
  const entries = (nodes) =>
    nodes.map((node) => ({
      kind: node.kind,
      item: prepareDslLabel(node.item),
      children: entries(node.children),
      origin: origin(node.span),
    }));
  const model = freeze({
    dialect: "ownership",
    version: 1,
    title: syntax.title,
    heading: prepareDslLabel(syntax.title, { context: "heading" }),
    trees: syntax.trees.map((tree) => ({
      title: prepareDslLabel(tree.title, { context: "heading" }),
      entries: entries(tree.entries),
      origin: origin(tree.span),
    })),
    links: syntax.links.map((edge) => ({
      from: edge.f,
      to: edge.t,
      kind: edge.k,
      label: compileAnnotatedText(edge.lab),
      result: compileAnnotatedText(edge.ret ?? ""),
      comment: compileAnnotatedText(edge.tip ?? "", { role: "comment" }),
      hot: Boolean(edge.hot),
      sources: [...edge.sources],
      files: [...edge.files],
      locs: [...edge.locs],
      origin: origin(edge.span),
    })),
    proses: [...syntax.proses],
    proseOrigins: syntax.proses.map((_, index) => origin(syntax.proseSpans?.[index])),
    origin: origin(syntax.span),
  });
  return validateOwnershipIR(model);
}
