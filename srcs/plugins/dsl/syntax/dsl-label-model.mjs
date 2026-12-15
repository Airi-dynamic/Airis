import { prepareAnnotationText, validateAnnotationText } from "./dsl-annotation-text.mjs";
import { compileAnnotatedText, validateAnnotatedText } from "./dsl-inline-model.mjs";
import { parseInline } from "./dsl-syntax.mjs";
import { annotationsFromInline } from "./dsl-annotation-model.mjs";

/** The owner supplies presentation semantics; identical syntax in a heading
 * and in a tree row can have different result/comment roles. */
export function prepareDslLabel(value, { context = "tree", textRole, noteRole, annotationRoles } = {}) {
  const item = typeof value === "string" ? parseInline(value) : value;
  const prose = context === "prose" || item.kind === "prose";
  const role =
    textRole ??
    (prose || (context === "tree" && item.kind !== "code" && item.kind !== "unwind") ? "prose" : "code");
  const commentRole = noteRole ?? (context === "tree" ? "comment" : "prose");
  const text = (source, role) => (source ? compileAnnotatedText(source, { role }) : null);
  const annotations = item.annotations ?? annotationsFromInline(item);
  return {
    text: compileAnnotatedText(item.text, { role }),
    ret: text(item.ret, context === "tree" ? "prose" : role),
    note: text(item.note, commentRole),
    type: text(item.type, "code"),
    peer: text(item.peer, "code"),
    rpc: text(item.rpc, "code"),
    rpcFrom: text(item.rpcFrom, "comment"),
    rpcTo: text(item.rpcTo, "comment"),
    rpcDirection: item.rpcDirection ?? "",
    kind: item.kind,
    hot: Boolean(item.hot),
    bullet: Boolean(item.bullet),
    anchor: item.anchor ?? "",
    file: item.file ?? "",
    loc: item.loc ?? "",
    tags: (item.tags ?? []).map((tag) => ({ file: tag.file, loc: tag.loc })),
    annotations: prepareAnnotationText(annotations, annotationRoles ?? { noteRole: commentRole }),
  };
}

export function validateDslLabel(
  item,
  { context = "tree", textRole, noteRole, annotationRoles, kinds = ["code", "prose", "cond", "unwind"] } = {},
) {
  if (
    !item ||
    !kinds.includes(item.kind) ||
    typeof item.hot !== "boolean" ||
    typeof item.bullet !== "boolean" ||
    !["anchor", "file", "loc"].every((key) => typeof item[key] === "string") ||
    !Array.isArray(item.tags) ||
    !item.tags.every((tag) => tag && typeof tag.file === "string" && typeof tag.loc === "string") ||
    !item.annotations ||
    !Array.isArray(item.annotations.sources)
  )
    throw Error("invalid DSL label");
  const role =
    textRole ??
    (context === "prose" ||
    item.kind === "prose" ||
    (context === "tree" && !["code", "unwind"].includes(item.kind))
      ? "prose"
      : "code");
  const commentRole = noteRole ?? (context === "tree" ? "comment" : "prose");
  const check = (text, role, optional = false) => {
    if (optional && text === null) return;
    validateAnnotatedText(text);
    if (text.role !== role) throw Error("invalid DSL label text role");
  };
  check(item.text, role);
  check(item.ret, context === "tree" ? "prose" : role, true);
  check(item.note, commentRole, true);
  for (const key of ["type", "peer", "rpc"]) check(item[key], "code", true);
  check(item.rpcFrom, "comment", true);
  check(item.rpcTo, "comment", true);
  if (
    item.rpc &&
    (!item.peer || !item.rpcFrom || !item.rpcTo || !["->", "<-", "<->"].includes(item.rpcDirection))
  )
    throw Error("incomplete RPC endpoints");
  validateAnnotationText(item.annotations, annotationRoles ?? { noteRole: commentRole });
  return item;
}
