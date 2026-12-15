import { parseMarkdownSyntax } from "../syntax/markdown-syntax.mjs";
import { parseTitleFence, titleFromAuthorTree } from "../../../plugins/markdown/document-title-model.mjs";
import { repositoryDocumentTitle } from "../../../src/shared/wire/document-identity.mjs";
import { assertStructuredFenceClosed } from "../../../plugins/sections/structured-document-model.mjs";

/** Most documents resolve in the first KiB. Late titles use the same author
 * parser; H1/file fallbacks are chosen only after the complete search. */
export function documentTitle(body, { tree, onParse, id = "document", onDiagnostic, filename = true } = {}) {
  const filenameTitle = filename ? repositoryDocumentTitle(id) : null;
  if (filenameTitle !== null) return filenameTitle;
  const source = String(body ?? "");
  for (let limit = 1024; ; limit *= 2) {
    const end = tree ? source.length : Math.min(source.length, limit);
    const prefix = source.slice(0, end);
    const parsed = tree ?? parseMarkdownSyntax(prefix);
    if (!tree) onParse?.({ sourceUnits: prefix.length });
    for (const node of parsed.children ?? []) {
      if (node.type !== "code" || node.lang !== "section" || String(node.meta ?? "").trim() !== "title")
        continue;
      // The unread suffix can turn a boundary's apparent closing fence into
      // body text. Admit only after the complete author line has been parsed.
      if (end < source.length && node.position?.end.offset === end) break;
      try {
        assertStructuredFenceClosed(node, prefix);
      } catch (error) {
        if (end === source.length) throw error;
        break;
      }
      const title = parseTitleFence(node);
      if (title) return title;
    }
    if (end === source.length) return titleFromAuthorTree(parsed, id, onDiagnostic, { filename });
  }
}

export function requiredDocumentTitle(body, id = "document", options = {}) {
  return documentTitle(body, { ...options, id });
}
