/** Only flow HTML comments are metadata. Inline HTML, fenced text and comments
 * embedded in a raw HTML block remain author content, even if their text matches. */
import { walkMarkdownNodes } from "../document/syntax/markdown-walk.mjs";
export function reviewMetadataComment(node, parent) {
  if (
    node.type !== "html" ||
    !["root", "blockquote", "listItem", "footnoteDefinition"].includes(parent?.type)
  )
    return null;
  const opening = /^\s*<!--\s*airi-review:/u.exec(node.value);
  if (!opening) return null;
  const end = node.value.indexOf("-->", opening[0].length);
  if (end < 0 || node.value.slice(end + 3).trim()) return null;
  return node.value.slice(opening[0].length, end).trim();
}

export function reviewMetadataComments(tree) {
  const comments = [];
  for (const { node, parent } of walkMarkdownNodes(tree)) {
    const raw = reviewMetadataComment(node, parent);
    if (raw !== null) comments.push({ node, raw });
  }
  return comments;
}
