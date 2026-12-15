/** One shared native fence inventory and origin authority; no report or section rendering. */
import { unified } from "unified";
import remarkParse from "remark-parse";
import {
  visitSyntaxNodes,
  immutableSyntaxOrigin,
} from "../../../compiler/document/syntax/syntax-observation.mjs";
import { syntaxTextOrigin } from "../../../compiler/document/syntax/markdown-syntax.mjs";

/**
 * Inventory the fenced code nodes that Remark will actually render, including
 * fences nested in blockquotes and list items. Source-rewrite tools use tools/markdown-fences.mjs to
 * restrict edits to physical top-level fences.
 */
const fenceFacts = new WeakMap(),
  fenceOrigins = new WeakMap();
/** Native syntax authority is not serialized in the fence inventory. */
export const renderedFenceOrigin = (fence) => fenceOrigins.get(fence);
export function scanRenderedMarkdownFences(source, parsedTree, { onWork } = {}) {
  const value = String(source);
  let lines;
  const work = {
    fenceFactsComputed: 0,
    fenceFactsReused: 0,
    fenceBoundaryCodeUnits: 0,
    fenceFullLineSplits: 0,
  };
  const lineAt = (point, suffix = false) => {
    if (!Number.isSafeInteger(point.offset) || point.offset < 0 || point.offset > value.length) {
      if (!lines) {
        lines = value.split(/\r\n|\r|\n/u);
        work.fenceFullLineSplits++;
      }
      return suffix ? (lines[point.line - 1]?.slice(point.column - 1) ?? "") : (lines[point.line - 1] ?? "");
    }
    let first = point.offset,
      last = point.offset;
    if (!suffix) while (first && value[first - 1] !== "\n" && value[first - 1] !== "\r") first--;
    while (last < value.length && value[last] !== "\n" && value[last] !== "\r") last++;
    work.fenceBoundaryCodeUnits += last - first;
    return value.slice(first, last);
  };
  const tree = parsedTree ?? unified().use(remarkParse).parse(value);
  const fences = [];
  visitSyntaxNodes(tree, "code", (node) => {
    const start = node.position?.start;
    const end = node.position?.end;
    if (!start || !end) return;
    const openerText = lineAt(start, true),
      closingText = lineAt(end);
    const origin = syntaxTextOrigin(node) ?? immutableSyntaxOrigin(node),
      cached = origin && fenceFacts.get(origin);
    const span = end.line - start.line;
    if (
      cached &&
      cached.openerText === openerText &&
      cached.closingText === closingText &&
      cached.span === span
    ) {
      work.fenceFactsReused++;
      if (cached.fence) {
        const fence = { ...cached.fence, line: start.line, end: end.line };
        fenceOrigins.set(fence, origin);
        fences.push(fence);
      }
      return;
    }
    work.fenceFactsComputed++;
    const opener = /^(`{3,}|~{3,})(.*)$/u.exec(openerText);
    if (!opener) {
      if (origin) fenceFacts.set(origin, { fence: null, openerText, closingText, span });
      return; // Indented code block, not a fenced block.
    }
    const markerRun = opener[1];
    const info = opener[2].trim();
    const close = new RegExp(`${markerRun[0]}{${markerRun.length},}[ \\t]*$`, "u");
    // A closing-looking suffix can still be literal code. Remark excludes
    // the actual closing line from value; unclosed code keeps that last line.
    let bodyLines = node.value ? 1 : 0;
    for (let i = 0; i < (node.value?.length ?? 0); i++) if (node.value.charCodeAt(i) === 10) bodyLines++;
    const fence = {
      line: start.line,
      end: end.line,
      closed: end.line - start.line > bodyLines && close.test(closingText),
      lang: node.lang ?? "",
      meta: node.meta ?? "",
      info,
      marker: markerRun[0],
      markerLength: markerRun.length,
      value: node.value ?? "",
    };
    if (origin) {
      fenceFacts.set(origin, { fence, openerText, closingText, span });
      fenceOrigins.set(fence, origin);
    }
    fences.push(fence);
  });
  onWork?.(work);
  return fences;
}
