/** Pure CommonMark section collection; independent of heading/Context output lowering. */
import { unified } from "unified";
import remarkParse from "remark-parse";
import { assertStructuredFenceClosed, analyzeStructuredDocument } from "./structured-document-model.mjs";

/** 收集目录投影需要的字段。普通标题无需解析，按稳定 id 直接关联。 */
export function collectStructuredSections(markdown, { filename = "document", reviewVersion = false } = {}) {
  const source = String(markdown ?? "");
  const tree = unified().use(remarkParse).parse(source);
  for (const node of tree.children) assertStructuredFenceClosed(node, source);
  return new Map(
    analyzeStructuredDocument(tree, { path: filename, value: source, data: { reviewVersion } }).sections.map(
      ({ section }) => [section.id, section],
    ),
  );
}
