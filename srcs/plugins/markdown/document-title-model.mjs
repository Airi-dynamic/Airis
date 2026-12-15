import { repositoryDocumentTitle } from "../../src/shared/wire/document-identity.mjs";
import { isContextExemption } from "../sections/context-exemption.mjs";
/** Pure opening-document rules shared by title admission and DocumentPlan. */
export function openingDocumentNode(tree, source = "") {
  let versionPreambleSeen = false;
  for (const node of tree.children ?? []) {
    if (node.type === "html" && /^\s*<!--[\s\S]*-->\s*$/u.test(node.value)) continue;
    if (node.data?.generated === "review-version") continue;
    const versionPreamble =
      !versionPreambleSeen &&
      node.type === "blockquote" &&
      /^> 版本范围：[^\r\n]*$/u.test(
        String(source).slice(node.position?.start.offset, node.position?.end.offset),
      );
    if (versionPreamble) {
      versionPreambleSeen = true;
      continue;
    }
    return node;
  }
  return null;
}

export function parseTitleFence(node, location = "document title") {
  if (node?.type !== "code" || node.lang !== "section" || String(node.meta ?? "").trim() !== "title")
    return null;
  const lines = String(node.value ?? "")
    .split(/\r?\n/u)
    .filter((line) => line.trim());
  if (lines.length === 0) return "";
  if (
    lines.length > 2 ||
    !/^title:(?:\s|$)/u.test(lines[0]) ||
    (lines.length === 2 && !isContextExemption(lines[1]))
  )
    throw new Error(`${location}: Section 标题只允许 title: <标题> 和 context: NO_NEED_TO_EXPLAIN`);
  const title = lines[0].slice("title:".length).trim();
  return title;
}

export function validateDocumentTitle(title, id = "document") {
  return String(title ?? "").trim() || id.split(/[\\/]/u).at(-1).replace(/\.md$/iu, "");
}

/** Repository filenames own ordinary titles; portable and review inputs retain their explicit declaration. */
export function titleFromAuthorTree(tree, id = "document", onDiagnostic, { filename = true } = {}) {
  const filenameTitle = filename ? repositoryDocumentTitle(id) : null;
  if (filenameTitle !== null) return filenameTitle;
  let title = null;
  for (const node of tree.children ?? []) {
    const value = parseTitleFence(node);
    if (!value) continue;
    if (title === null) title = value;
    else onDiagnostic?.("多个文档标题：使用首个标题，保留正文");
  }
  const text = (node) => node.value ?? (node.children ?? []).map(text).join("");
  return validateDocumentTitle(
    title ?? text((tree.children ?? []).find((node) => node.type === "heading" && node.depth === 1) ?? {}),
    id,
  );
}
