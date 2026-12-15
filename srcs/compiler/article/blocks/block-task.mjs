import { remarkSymbols } from "../../symbols/providers/symbols-remark.mjs";
import { analyzePageRegion } from "./block-page-analysis.mjs";
import { renderBlockRegion } from "./block-render-kernel.mjs";
import { scanSourceCitations } from "../../source/bindings/source-citations.mjs";
import { codeTokenClass } from "../../../render/code/code-palette.mjs";

/** Prepared analysis depends only on this block's palette. Token class names
 * are content-defined; the document still validates global palette collisions. */
export async function prepareBlockSemanticPage(value, task) {
  const { prepareSemanticBlock } = await import("../../semantic/blocks/semantic-block-preparation.mjs");
  value.semanticPage = await prepareSemanticBlock({
    kind: "semantic-page",
    ordinal: task.ordinal,
    block: value.block,
    inlineExecution: task.inlineExecution,
    analysisKey: task.analysisKey,
    cacheRoot: task.cacheRoot,
    force: task.force,
    admittedWorkerBytes: task.admittedWorkerBytes,
    freshBlock: task.freshBlock,
    onWork: (work) => Object.assign((value.timings ??= {}), work),
    palette: value.block.palette.map((rule) => [rule, codeTokenClass(rule)]),
  });
  return value;
}

/** Scheduling does not select semantics. Inline execution borrows its parent's
 * admitted CPU/memory; worker execution supplies the same immutable task data. */
export async function executeBlockTask(task, { onFreshBlock } = {}) {
  if (!Number.isSafeInteger(task.ordinal) || task.ordinal < 0) throw Error("invalid block task ordinal");
  if (task.kind === "highlight-block")
    return (await import("../../renderer/code/highlight-kernel.mjs")).highlightCodeBlock(task.node);
  if (task.kind === "citations") {
    const file = {
      path: task.sourcePath,
      value: task.md ?? "",
      data: { sourceCitations: scanSourceCitations(task.sourceChunks ?? [task.md ?? ""]) },
    };
    const started = performance.now();
    await remarkSymbols(task.symbols)({ type: "root", children: [] }, file);
    return { ...file.data.symbols, elapsedMs: performance.now() - started };
  }
  if (task.kind === "semantic-page")
    return (await import("../../semantic/blocks/semantic-block-preparation.mjs")).prepareSemanticBlock(task);
  if (task.kind === "region-search")
    return (await import("./block-search-kernel.mjs")).renderBlockSearchFacts(task);
  if (task.kind === "page-region") return analyzePageRegion(task);
  return renderBlockRegion(task, { onFreshBlock });
}
