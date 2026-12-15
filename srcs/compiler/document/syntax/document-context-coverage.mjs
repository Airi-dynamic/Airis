import { parseMarkdownSyntax } from "./markdown-parser.mjs";
import { ACTIVE_DSL_FENCES } from "../../../plugins/sections/custom-block-fences.mjs";
import {
  CONTEXT_EXEMPTION,
  isCodeContextExemption,
  isContextExemption,
} from "../../../plugins/sections/context-exemption.mjs";
import { parseTitleFence } from "../../../plugins/markdown/document-title-model.mjs";
import { parseStructuredSection } from "../../../plugins/sections/structured-document-model.mjs";

const counters = () => ({ explained: 0, exempt: 0, missing: 0, invalid: 0 });
const isSourceContext = (node) => node?.type === "code" && node.lang === "context";
export const CONTEXT_COMPATIBILITY_RETIREMENT_NOTICE =
  "所有可发布集合已通过 Context 检查。请立即移除 --pre-allow-missing-context 及其兼容实现。";

/** Inspect authored nodes before lowering so adjacency, nesting and positions
 * agree with the renderer. Source Context syntax and bindings are still
 * validated by the normal source/DSL compilation paths. */
export function documentContextCoverage(source, { tree = parseMarkdownSyntax(source), sourcePath } = {}) {
  const coverage = { sections: counters(), titles: counters(), code: counters(), issues: [] };
  const issue = (group, node, status, message) => {
    coverage[group][status]++;
    coverage.issues.push({ group, status, line: node.position?.start.line ?? 1, message });
  };
  const walk = (parent) => {
    const siblings = parent.children ?? [];
    for (const [index, node] of siblings.entries()) {
      if (node.type !== "code") {
        walk(node);
        continue;
      }
      if (node.lang === "section") {
        const title = String(node.meta ?? "").trim() === "title";
        const group = title ? "titles" : "sections";
        try {
          if (title) {
            parseTitleFence(node);
            if (node.value.split(/\r?\n/u).some(isContextExemption)) coverage.titles.exempt++;
            else issue(group, node, "missing", `section title 须声明 context: ${CONTEXT_EXEMPTION}`);
          } else {
            const section = parseStructuredSection(node);
            if (section.context) coverage.sections.explained++;
            else if (section.contextExempt) coverage.sections.exempt++;
            else
              issue(group, node, "missing", `Section ${section.number}「${section.topic}」缺少章节 Context`);
          }
        } catch (error) {
          issue(group, node, "invalid", error.message);
        }
        continue;
      }
      if (ACTIVE_DSL_FENCES.has(node.lang)) continue;
      const previous = siblings[index - 1];
      if (isSourceContext(previous) && node.lang) coverage.code.explained++;
      else if (isCodeContextExemption(previous)) coverage.code.exempt++;
      else
        issue(
          "code",
          node,
          "missing",
          `代码块（${node.lang ?? "无语言名"}）缺少紧邻的源码 Context 或显式豁免`,
        );
    }
  };
  walk(tree);
  return { ...coverage, sourcePath };
}

export function assertDocumentContextCoverage(
  source,
  { allowMissingContext, requireSectionContext = true, ...options } = {},
) {
  const result = documentContextCoverage(source, options);
  const failures = result.issues.filter(
    (issue) =>
      issue.status !== "missing" ||
      (allowMissingContext !== true && (requireSectionContext || issue.group !== "sections")),
  );
  if (!failures.length) return;
  const location = result.sourcePath ?? "<input>";
  const shown = failures.slice(0, 8);
  const lines = shown.map((failure) => `${location}:${failure.line}: ${failure.message}`);
  if (failures.length > shown.length)
    lines.push(`另有 ${failures.length - shown.length} 处，见 make verify ACTION=context`);
  throw Error(lines.join("\n"));
}
