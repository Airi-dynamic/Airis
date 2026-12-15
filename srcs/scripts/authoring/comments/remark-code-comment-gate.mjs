import { ACTIVE_DSL_FENCES } from "../../../plugins/sections/custom-block-validation.mjs";
import { canonicalLanguage, isSupportedCodeLanguage } from "./code-language-registry.mjs";
import { commentGateDiagnostics } from "./code-annotations.mjs";

/** Check author source before custom blocks consume context-adjacent code nodes. */
export default function remarkCodeCommentGate({ allowUnreasonedCommentSkip = false } = {}) {
  return (tree, file) => {
    // Diff/source surfaces have their own checker. Ordinary authored fences
    // remain subject to this gate even inside a valid review document.
    const blocks = [];
    const visit = (node) => {
      if (
        node.type === "code" &&
        node.lang &&
        !ACTIVE_DSL_FENCES.has(node.lang) &&
        isSupportedCodeLanguage(node.lang) &&
        !["diff", "source"].includes(node.lang)
      )
        blocks.push({
          text: node.value,
          language: canonicalLanguage(node.lang),
          meta: node.meta,
          markdownLine: node.position?.start?.line ?? 1,
        });
      for (const child of node.children ?? []) visit(child);
    };
    visit(tree);
    const result = commentGateDiagnostics(blocks, { allowUnreasonedCommentSkip });
    file.data.commentGate = {
      version: result.version,
      checkedBlocks: result.checkedBlocks,
      checkedLines: result.checkedLines,
      bypasses: result.bypasses,
    };
    if (result.failures.length)
      throw Error(
        result.failures
          .map((item) => `${file.path ?? "<input>"}:${item.line}: [${item.language}] ${item.message}`)
          .join("\n"),
      );
    for (const item of result.bypasses)
      file.message(`[comment-skip] [${item.language}] ${item.reason}`, { line: item.line, column: 1 });
  };
}
