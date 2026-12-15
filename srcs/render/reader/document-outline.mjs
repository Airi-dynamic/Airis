/** Portal outlines share the reader's CommonMark parser and section grammar. */
import { parseMarkdownSyntax } from "../../compiler/document/syntax/markdown-parser.mjs";
import { openingDocumentNode } from "../../plugins/markdown/document-title-model.mjs";
import { dslInlineText } from "../../plugins/dsl/syntax/dsl-inline-model.mjs";
import {
  parseStructuredSection,
  assertStructuredFenceClosed,
  isMirrorHeading,
} from "../../plugins/sections/structured-document-model.mjs";

const headingText = (node) =>
  node.type === "text" || node.type === "inlineCode"
    ? node.value
    : (node.children ?? []).map(headingText).join("");

/** Top-level headings and section fences in document order, with physical lines. */
export function documentOutline(markdown, { tree } = {}) {
  const source = String(markdown ?? "");
  const items = [];
  const syntax = tree ?? parseMarkdownSyntax(source),
    children = syntax.children,
    opening = openingDocumentNode(syntax, source);
  for (const [index, node] of children.entries()) {
    if (node === opening && node.type === "heading" && node.depth === 1) continue;
    // 源码目录镜像与其下方 section 是同一项，只列 section。
    if (isMirrorHeading(children, index, { derived: true })) continue;
    if (node.type === "code" && node.lang === "section" && node.meta)
      assertStructuredFenceClosed(node, source);
    const line = node.position.start.line;
    if (node.type === "heading") {
      items.push({ depth: node.depth, label: headingText(node), line });
    } else if (node.type === "blogPost") {
      items.push({ depth: 3, label: node.data.title, line });
    } else if (node.type === "code" && node.lang === "section" && node.meta && node.meta !== "title") {
      const section = parseStructuredSection(node, `section fence at line ${line}`);
      items.push({
        depth: section.depth,
        label: `${section.number} · ${dslInlineText(section.topic)}`,
        line,
      });
    }
  }
  return items;
}
