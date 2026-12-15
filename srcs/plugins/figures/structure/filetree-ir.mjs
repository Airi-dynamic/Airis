import { validateFiletreeModel, validateFiletreeStructure, parseFiletreeRecords } from "./filetree-model.mjs";
import { compileAnnotatedText, validateAnnotatedText } from "../../dsl/syntax/dsl-inline-model.mjs";
import { prepareAnnotationText, validateAnnotationText } from "../../dsl/syntax/dsl-annotation-text.mjs";
import { validateAnnotations } from "../../domain/domain-model-validation.mjs";
import {
  isFiletreeCodeRegion,
  filetreePathListParts,
  filetreeSymbolListParts,
} from "../../../src/shared/figures/filetree-label.mjs";
import {
  freezeDomainRecord as freeze,
  isDeeplyFrozenRecord as deeplyFrozen,
  copyRelativeRange,
  assertRelativeOrigin,
} from "../../domain/domain-record.mjs";
const certified = new WeakSet();
const origin = (range) => ({ coordinateSpace: "dsl-body", range: copyRelativeRange(range) });
function presentation(kind, label, description, type, children) {
  const paths = filetreePathListParts(label);
  const members = kind === "symbol" ? filetreeSymbolListParts(label) : null;
  return {
    atoms: paths ?? members,
    labelRole: paths ? "path-list" : members ? "symbol-list" : "",
    textRole: kind === "region" && !isFiletreeCodeRegion(label) ? "prose" : "code",
    role:
      kind === "symbol" && label === "//" && description && !type && !children.length
        ? "comment"
        : "structural",
  };
}
export function validateFiletreeIR(model) {
  if (certified.has(model)) return model;
  if (
    !model ||
    model.dialect !== "filetree" ||
    model.version !== 1 ||
    !Array.isArray(model.proseOrigins) ||
    model.proseOrigins.length !== model.prose?.length
  )
    throw Error("invalid filetree IR");
  assertRelativeOrigin(model.origin);
  model.proseOrigins.forEach(assertRelativeOrigin);
  validateFiletreeStructure(model, {
    label: (node) => node.label?.source,
    validateNode(node) {
      const check = (text, role) => {
        validateAnnotatedText(text);
        if (text.role !== role) throw Error("invalid filetree text role");
      };
      assertRelativeOrigin(node.origin);
      if (typeof node.important !== "boolean") throw Error("invalid filetree emphasis");
      if (node.type !== null) check(node.type, "code");
      if (node.description !== null) check(node.description, "comment");
      validateAnnotationText(node.annotations, { noteRole: "comment" });
      validateAnnotations(
        node.annotations,
        (message) => {
          throw Error(message);
        },
        validateAnnotatedText,
      );
      const expected = presentation(node.kind, node.label.source, node.description, node.type, node.children);
      check(node.label, expected.textRole);
      if (node.role !== expected.role || node.labelRole !== expected.labelRole)
        throw Error("invalid filetree semantic label classification");
      if (expected.atoms === null) {
        if (node.atoms !== null) throw Error("unexpected filetree label atoms");
      } else {
        if (!Array.isArray(node.atoms) || node.atoms.length !== expected.atoms.length)
          throw Error("invalid filetree label atoms");
        node.atoms.forEach((atom, index) => {
          check(atom, "code");
          if (atom.source !== expected.atoms[index]) throw Error("filetree label atom changed");
        });
      }
    },
  });
  if (deeplyFrozen(model)) certified.add(model);
  return model;
}
function prepareEntry(node, children) {
  const info = presentation(node.kind, node.label, node.description, node.type, children);
  return {
    kind: node.kind,
    label: compileAnnotatedText(node.label, { role: info.textRole }),
    atoms: info.atoms?.map((part) => compileAnnotatedText(part, { role: "code" })) ?? null,
    labelRole: info.labelRole,
    role: info.role,
    type: node.type ? compileAnnotatedText(node.type, { role: "code" }) : null,
    description: node.description ? compileAnnotatedText(node.description, { role: "comment" }) : null,
    important: Boolean(node.important),
    annotations: prepareAnnotationText(node.annotations, { noteRole: "comment" }),
    children,
    origin: origin(node.span),
  };
}
/** The compiler consumes finalized syntax records directly. It owns one IR
 * tree, never a complete syntax tree plus its recursive cleanup/IR copies. */
export function parseFiletreeIR(body, meta) {
  const roots = [],
    prose = [],
    proseOrigins = [],
    stack = [];
  let title, span;
  for (const record of parseFiletreeRecords(body, meta)) {
    if (record.kind === "prose") {
      prose.push(record.text);
      proseOrigins.push(origin(record.span));
    } else if (record.kind === "end") {
      title = record.title;
      span = record.span;
    } else {
      // The next finalized record closes the preceding sibling/ancestor path.
      // Freeze those completed descendants before their parent; the final
      // domain freeze can then reuse the existing receipt without deep calls.
      while (stack.length > record.depth) freeze(stack.pop());
      const entry = prepareEntry(record.node, []);
      if (stack.length) {
        const parent = stack.at(-1);
        // A parent-owned explanation may cease to be a leaf when the next
        // finalized record arrives. All other normalized fields stay equal.
        parent.role = "structural";
        parent.children.push(entry);
      } else roots.push(entry);
      stack.push(entry);
    }
  }
  while (stack.length) freeze(stack.pop());
  return validateFiletreeIR(
    freeze({ dialect: "filetree", version: 1, title, roots, prose, proseOrigins, origin: origin(span) }),
  );
}
export function prepareFiletreeIR(value) {
  if (certified.has(value)) return value;
  if (value?.dialect === "filetree") {
    validateFiletreeIR(value);
    if (certified.has(value)) return value;
    const captured = freeze(structuredClone(value));
    certified.add(captured);
    return captured;
  }
  validateFiletreeModel(value);
  const roots = [],
    pending = [{ nodes: value.roots, index: 0, children: roots, owner: null }];
  while (pending.length) {
    const current = pending.at(-1);
    if (current.index === current.nodes.length) {
      pending.pop();
      if (current.owner) pending.at(-1).children.push(freeze(prepareEntry(current.owner, current.children)));
      continue;
    }
    const node = current.nodes[current.index++];
    if (node.children.length) pending.push({ nodes: node.children, index: 0, children: [], owner: node });
    else current.children.push(freeze(prepareEntry(node, [])));
  }
  return validateFiletreeIR(
    freeze({
      dialect: "filetree",
      version: 1,
      title: value.title,
      roots,
      prose: [...value.prose],
      proseOrigins: value.prose.map((_, i) => origin(value.proseSpans?.[i])),
      origin: origin(value.span),
    }),
  );
}
