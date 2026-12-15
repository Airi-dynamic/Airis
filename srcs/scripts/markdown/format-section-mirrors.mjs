import { unified } from "unified";
import remarkParse from "remark-parse";
import { mirrorExpectation, mirrorHeadingLine } from "../../plugins/sections/structured-document-model.mjs";
import { CONTEXT_EXEMPTION, isContextExemption } from "../../plugins/sections/context-exemption.mjs";
import { documentIdentity } from "../../src/shared/wire/document-identity.mjs";
const parser = unified().use(remarkParse);
const hasTitleExemption = (value) => value.split(/\r?\n/u).some(isContextExemption);

function titleDeclaration(title, newline) {
  return [
    mirrorHeadingLine(1, title),
    "```section title",
    `title: ${title}`,
    `context: ${CONTEXT_EXEMPTION}`,
    "```",
  ].join(newline);
}

function mirrorsCurrent(text, filename) {
  const lines = text.split(/\r?\n/u);
  const title = filename && documentIdentity(filename).title;
  if (title && lines[0] !== mirrorHeadingLine(1, title)) return false;
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    if (!fence) {
      const match = /^( {0,3})(`{3,}|~{3,})([^\r\n]*)$/u.exec(lines[i]);
      if (!match) continue;
      const info = match[3].trim().split(/\s+/u);
      fence = {
        close: new RegExp("^ {0,3}" + match[2][0] + "{" + match[2].length + ",}\\s*$", "u"),
        lang: info[0],
        meta: info.slice(1).join(" "),
        start: i,
      };
      if (match[1] && fence.lang === "section") return false;
    } else if (fence.close.test(lines[i])) {
      if (fence.lang === "section") {
        if (
          title &&
          fence.meta === "title" &&
          lines.slice(0, i + 1).join("\n") !== titleDeclaration(title, "\n")
        )
          return false;
        const expected = mirrorExpectation({
          type: "code",
          lang: "section",
          meta: fence.meta,
          value: lines.slice(fence.start + 1, i).join("\n"),
        });
        if (expected && lines[fence.start - 1] !== mirrorHeadingLine(expected.depth, expected.text))
          return false;
      }
      fence = null;
    }
  }
  return !fence || fence.lang !== "section";
}
/** Only generated headings and the former document-title declaration are edited. */
export function formatSectionMirrors(source, { filename } = {}) {
  const text = String(source),
    newline = text.includes("\r\n") ? "\r\n" : "\n";
  if (mirrorsCurrent(text, filename)) return { output: text, changes: 0 };
  const lines = text.split(/\r?\n/u),
    children = parser.parse(text).children,
    edits = [];
  for (const [index, node] of children.entries()) {
    const expected = mirrorExpectation(node);
    if (!expected) continue;
    const start = node.position.start.line,
      previous = children[index - 1];
    const line = mirrorHeadingLine(expected.depth, expected.text);
    if (previous?.type === "heading" && previous.position.end.line === start - 1) {
      const from = previous.position.start.line;
      if (from !== start - 1 || lines[from - 1] !== line) edits.push({ from, to: start - 1, lines: [line] });
    } else
      edits.push({
        from: start,
        to: start - 1,
        lines: [...(start > 1 && lines[start - 2].trim() ? [""] : []), line],
      });
  }
  for (const edit of edits.reverse()) lines.splice(edit.from - 1, edit.to - edit.from + 1, ...edit.lines);
  let output = lines.join(newline);
  if (filename) {
    const identity = documentIdentity(filename),
      nodes = parser.parse(output).children,
      changes = [];
    let inserted = false;
    for (const [index, node] of nodes.entries()) {
      if (node.type !== "code" || node.lang !== "section" || String(node.meta ?? "").trim() !== "title")
        continue;
      const previous = nodes[index - 1],
        paired = previous?.type === "heading" && previous.position.end.line === node.position.start.line - 1;
      const from = paired ? previous.position.start.offset : node.position.start.offset;
      const keepExemption = !inserted && from === 0 && hasTitleExemption(node.value);
      const title = keepExemption
        ? titleDeclaration(identity.title, newline)
        : mirrorHeadingLine(1, identity.title);
      changes.push({
        from,
        to: node.position.end.offset,
        text: inserted ? "" : title,
      });
      inserted = true;
    }
    if (!inserted) {
      const first = nodes.find((node) => !(node.type === "html" && /^\s*<!--/.test(node.value)));
      if (first?.type === "heading" && first.depth === 1)
        changes.push({
          from: first.position.start.offset,
          to: first.position.end.offset,
          text: mirrorHeadingLine(1, identity.title),
        });
      else
        changes.push({
          from: first?.position.start.offset ?? 0,
          to: first?.position.start.offset ?? 0,
          text: mirrorHeadingLine(1, identity.title) + newline + newline,
        });
    }
    for (const change of changes.sort((a, b) => b.from - a.from))
      output = output.slice(0, change.from) + change.text + output.slice(change.to);
  }
  return { output, changes: output === text ? 0 : Math.max(1, edits.length) };
}
