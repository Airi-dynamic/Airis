import { computeLinks } from "monaco-editor/editor/common/languages/linkComputer.js";
import { createHash } from "node:crypto";
import { analyzeCodeDisplay } from "./code-annotation-model.mjs";

export const CODE_ARTIFACT_ABI = "airi-code/3";
const hash = (text) => createHash("sha256").update(text).digest("hex");
const textOf = (node) => (node.type === "text" ? node.value : (node.children ?? []).map(textOf).join(""));
const flags = (style, prefix) =>
  ((style[`${prefix}-font-style`] ?? style["font-style"]) === "italic" ? 1 : 0) |
  (/bold|[6-9]00/.test(style[`${prefix}-font-weight`] ?? style["font-weight"] ?? "") ? 2 : 0) |
  ((style[`${prefix}-text-decoration`] ?? style["text-decoration"])?.includes("underline") ? 4 : 0) |
  ((style[`${prefix}-text-decoration`] ?? style["text-decoration"])?.includes("line-through") ? 8 : 0);
const declarations = (value) =>
  Object.fromEntries(
    String(value ?? "")
      .split(";")
      .flatMap((item) => {
        const at = item.indexOf(":");
        return at < 0 ? [] : [[item.slice(0, at).trim(), item.slice(at + 1).trim()]];
      }),
  );

/** Reuse the completed TextMate result; this projection never tokenizes source again. */
export function codeArtifactFromHast(pre) {
  const code = pre.children?.find((node) => node.tagName === "code");
  if (!code) return null;
  const text = textOf(code);
  const sourceLines = text.split(/\r\n|\r|\n/u);
  const links = computeLinks({
    getLineCount: () => sourceLines.length,
    getLineContent: (line) => sourceLines[line - 1],
  }).filter((link) => /^https?:\/\//iu.test(link.url));
  const language = pre.properties?.dataLanguage ?? "text";
  const analysis = analyzeCodeDisplay({
    text,
    language,
    meta: code.properties?.dataCodeMeta ?? pre.properties?.dataCodeMeta ?? "",
    markdownLine: Number(code.properties?.dataMarkdownLine ?? pre.properties?.dataMarkdownLine ?? 1),
  });
  const palette = [],
    styles = new Map(),
    lines = [[]],
    lexical = [[]];
  let column = 0;
  const visit = (node, inherited, inheritedType = 0) => {
    const type = Number(node.properties?.dataAiriTokenType ?? inheritedType);
    const style = { ...inherited, ...declarations(node.properties?.style) };
    if (node.type === "text") {
      const tuple = [
        style["--shiki-instrument-light"] ?? style.color ?? "#000000",
        style["--shiki-instrument-dark"] ?? style.color ?? "#d4d4d4",
        flags(style, "--shiki-instrument-light"),
        flags(style, "--shiki-instrument-dark"),
      ];
      const key = JSON.stringify(tuple);
      if (!styles.has(key)) {
        styles.set(key, palette.length);
        palette.push(tuple);
      }
      const color = styles.get(key);
      const parts = node.value.split("\n");
      for (let i = 0; i < parts.length; i++) {
        if (i) {
          lines.push([]);
          lexical.push([]);
          column = 0;
        }
        if (!parts[i].length) continue;
        const line = lines.at(-1);
        if (!line.length || line.at(-1) !== color) line.push(column, color);
        const roles = lexical.at(-1);
        if (!roles.length || roles.at(-1) !== type) roles.push(column, type);
        column += parts[i].length;
      }
    } else for (const child of node.children ?? []) visit(child, style, type);
  };
  visit(code, declarations(pre.properties?.style));
  return {
    abi: CODE_ARTIFACT_ABI,
    hash: hash(text),
    sourceHash: hash(analysis.sourceText),
    language,
    palette,
    lines,
    lexical,
    ...(links.length ? { links } : {}),
    ...(analysis.annotations.length ? { annotations: analysis.mapping } : {}),
  };
}

export function attachCodeArtifacts(tree) {
  const pending = [tree];
  while (pending.length) {
    const node = pending.pop();
    if (node.tagName === "pre" && node.children?.some((child) => child.tagName === "code")) {
      node.properties ??= {};
      const artifact = codeArtifactFromHast(node);
      node.properties.dataCodeArtifact = JSON.stringify(artifact);
    } else pending.push(...(node.children ?? []));
  }
}
