import { parseMarkdownSyntax } from "../../compiler/document/syntax/markdown-parser.mjs";
import { isContextExemption } from "./context-exemption.mjs";
import { isContextSourceLine, parsePlainContextPhase } from "./context-model.mjs";

export const SECTION_CONTEXT_PHASES = ["upstream", "overview", "downstream"];
const allowed = new Set([
  "root",
  "paragraph",
  "text",
  "emphasis",
  "strong",
  "delete",
  "inlineCode",
  "link",
  "break",
  "list",
  "listItem",
  "table",
  "tableRow",
  "tableCell",
]);

export function proseTree(markdown, location, bodyLine = 1, sourceLine = 0, proseLines) {
  const tree = parseMarkdownSyntax(markdown);
  const where = (node) => {
    const index = (node.position?.start?.line ?? 1) - 1;
    const line = proseLines?.[index] ?? bodyLine + index;
    return (
      `${location}（围栏正文第 ${line} 行` + (sourceLine ? `，文档第 ${sourceLine + line} 行` : "") + "）"
    );
  };
  const visit = (node) => {
    if (!allowed.has(node.type))
      throw Error(`${where(node)}: 章节上下文不支持 ${node.type}；只允许段落、列表、表格和安全行内内容`);
    if (node.type === "link") {
      const protocol = /^([a-z][a-z\d+.-]*):/iu.exec(node.url.replace(/[\u0000-\u0020]/gu, ""));
      if (protocol && !["http", "https", "mailto"].includes(protocol[1].toLowerCase()))
        throw Error(`${where(node)}: 章节上下文链接协议不安全`);
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(tree);
  return tree;
}

export function sectionOverviewText(markdown) {
  return overviewText(parseMarkdownSyntax(markdown));
}

function overviewText(tree) {
  const read = (node) =>
    node.value ??
    (node.children ?? [])
      .map(read)
      .join(["root", "list", "listItem", "table", "tableRow"].includes(node.type) ? " " : "");
  return read(tree).replace(/\s+/gu, " ").trim();
}

/** Split before field parsing. Positions are 1-based within the fence body;
 * using lines/columns keeps both AST and fence-collector paths CRLF-safe. */
export function parseSectionContext(value, location = "section", sourceLine = 0, parsedProse) {
  const lines = String(value ?? "").split(/\r?\n/u);
  const where = (line) =>
    `${location}（围栏正文第 ${line} 行` + (sourceLine ? `，文档第 ${sourceLine + line} 行` : "") + "）";
  const at = lines.findIndex((line) => /^context:\s*$/u.test(line) || isContextExemption(line));
  if (at < 0) return { header: lines.join("\n"), context: null };
  if (isContextExemption(lines[at])) {
    if (lines.slice(at + 1).some((line) => /^context:/u.test(line)))
      throw Error(`${where(at + 1)}: context 只能出现一次`);
    lines[at] = "";
    return { header: lines.join("\n"), context: null, contextExempt: true };
  }
  const markers = [];
  for (let i = at + 1; i < lines.length; i++) {
    if (/^context:\s*$/u.test(lines[i]) || isContextExemption(lines[i]))
      throw Error(`${where(i + 1)}: context 只能出现一次`);
    const match = /^(upstream|overview|downstream):\s*$/u.exec(lines[i]);
    if (match) markers.push({ key: match[1], line: i });
  }
  if (markers.length !== 3 || markers.some((m, i) => m.key !== SECTION_CONTEXT_PHASES[i]))
    throw Error(`${where(at + 1)}: section context 必须依次包含且只包含 upstream、overview、downstream 三段`);
  if (lines.slice(at + 1, markers[0].line).some((line) => line.trim()))
    throw Error(`${where(at + 2)}: upstream 前不能有游离正文`);
  const context = { positions: {}, declarationLine: at + 1 };
  let overview;
  for (const [i, marker] of markers.entries()) {
    let start = marker.line + 1,
      end = (markers[i + 1]?.line ?? lines.length) - 1;
    while (start <= end && !lines[start].trim()) start++;
    while (end >= start && !lines[end].trim()) end--;
    if (start > end) throw Error(`${where(marker.line + 1)}: ${marker.key} 正文不能为空`);
    const first = lines[start].search(/\S/u);
    const phaseLines = lines.slice(start, end + 1);
    const phaseLocation = `${location}:context.${marker.key}`;
    let proseLines;
    let markdown = phaseLines.join("\n");
    if (phaseLines.some(isContextSourceLine)) {
      const phase = parsePlainContextPhase(markdown, where(start + 1) + ` ${marker.key}`);
      markdown = phase.body;
      (context.sources ??= {})[marker.key] = phase.sources;
      const firstProse = phaseLines.findIndex((line) => line.trim() && !isContextSourceLine(line));
      proseLines = phaseLines
        .slice(firstProse)
        .flatMap((line, index) => (isContextSourceLine(line) ? [] : [start + firstProse + index + 1]));
    } else markdown = markdown.trim();
    context[marker.key] = markdown;
    context.positions[marker.key] = {
      start: { line: start + 1, column: first + 1 },
      end: { line: end + 1, column: lines[end].trimEnd().length + 1 },
    };
    const tree = proseTree(markdown, phaseLocation, start + 1, sourceLine, proseLines);
    if (parsedProse) parsedProse[marker.key] = tree;
    if (marker.key === "overview") overview = overviewText(tree);
  }
  return { header: lines.slice(0, at).join("\n"), context, overview };
}
