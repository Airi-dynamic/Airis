import { validateCallchainModel, validateCallchainStructure } from "./callchain.mjs";
import { prepareDslLabel, validateDslLabel } from "../../dsl/syntax/dsl-label-model.mjs";
import { compileAnnotatedText, validateAnnotatedText } from "../../dsl/syntax/dsl-inline-model.mjs";
import { normalizeTreeCallable } from "../../../src/shared/figures/tree-callable.mjs";
import {
  freezeDomainRecord as freeze,
  isDeeplyFrozenRecord as deeplyFrozen,
  copyRelativeRange,
  assertRelativeOrigin,
} from "../../domain/domain-record.mjs";
const certified = new WeakSet();
const kinds = Object.freeze(["code", "cond", "prose", "band", "wave", "unwind"]);
const origin = (range) => ({ coordinateSpace: "dsl-body", range: copyRelativeRange(range) });
function role(item, children) {
  const band = ["band", "wave", "unwind"].includes(item.kind);
  if (!item.text.source && item.note && !item.ret && !item.type && !item.rpc && !band && !children.length)
    return "comment";
  return item.kind === "prose" && !children.length ? "annotation" : "structural";
}
export function validateCallchainIR(model) {
  if (certified.has(model)) return model;
  if (
    !model ||
    model.dialect !== "calltree" ||
    model.version !== 1 ||
    !Array.isArray(model.proseOrigins) ||
    model.proseOrigins.length !== model.prose?.length
  )
    throw Error("invalid callchain IR");
  assertRelativeOrigin(model.origin);
  model.proseOrigins.forEach(assertRelativeOrigin);
  validateCallchainStructure(model, (node) => {
    assertRelativeOrigin(node.origin);
    validateDslLabel(node.item, { kinds });
    if ((node.item.rpc === null) !== (node.item.peer === null))
      throw Error("incomplete callchain RPC endpoints");
    if (node.role !== role(node.item, node.children)) throw Error("invalid callchain explanation ownership");
    if (["code", "unwind"].includes(node.item.kind)) {
      validateAnnotatedText(node.callable);
      if (
        node.callable.role !== "code" ||
        node.callable.source !== normalizeTreeCallable(node.item.text.source, true)
      )
        throw Error("invalid callchain callable projection");
    } else if (node.callable !== null) throw Error("non-callable node has a callable projection");
  });
  if (deeplyFrozen(model)) certified.add(model);
  return model;
}
export function prepareCallchainIR(syntax) {
  if (certified.has(syntax)) return syntax;
  if (syntax?.dialect === "calltree") {
    validateCallchainIR(syntax);
    if (certified.has(syntax)) return syntax;
    const captured = freeze(structuredClone(syntax));
    certified.add(captured);
    return captured;
  }
  validateCallchainModel(syntax);
  const entries = (nodes) =>
    nodes.map((node) => {
      const item = prepareDslLabel(node.item),
        children = entries(node.children);
      return {
        item,
        children,
        role: role(item, children),
        callable: ["code", "unwind"].includes(item.kind)
          ? compileAnnotatedText(normalizeTreeCallable(item.text.source, true), { role: "code" })
          : null,
        origin: origin(node.span),
      };
    });
  return validateCallchainIR(
    freeze({
      dialect: "calltree",
      version: 1,
      title: syntax.title,
      roots: entries(syntax.roots),
      prose: [...syntax.prose],
      proseOrigins: syntax.prose.map((_, index) => origin(syntax.proseSpans?.[index])),
      origin: origin(syntax.span),
    }),
  );
}
