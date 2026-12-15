import { captureReadingRuns } from "../reader/reading-presentation.mjs";
import { CODE_TOKEN_CLASS_SOURCE } from "../code/code-palette.mjs";
/** Text projection for the Web minimap, independent of author DSL.
 * Preserve actual glyphs/whitespace and both Shiki theme colours; never synthesize
 * characters from line lengths. Only adjacent packages are decoded by readers. */
const attr = (node, key) => node.attrs?.find((item) => item.name === key)?.value;
const skip = new Set(["script", "style", "template"]);
const widthOf = (char) => (/[^\u0000-\u00ff]/u.test(char) ? 2 : 1);
export function readingMapPalette(source = "") {
  const colors = new Map();
  for (const match of source.matchAll(
    new RegExp(":is\\(\\.code-(light|dark)\\.(" + CODE_TOKEN_CLASS_SOURCE + ")[^{}]*\\)\\{([^}]*)\\}", "gu"),
  )) {
    const color = /(?:^|;)color:(#[a-f\d]{3,8})(?:;|$)/iu.exec(match[3])?.[1];
    if (!color) continue;
    const pair = colors.get(match[2]) ?? ["#526075", "#c6cbd3"];
    pair[match[1] === "dark" ? 1 : 0] = color;
    colors.set(match[2], pair);
  }
  return colors;
}
export function projectGlyphTexture(nodes, colors = new Map()) {
  const lines = [],
    images = [],
    blocks = [],
    palette = [],
    indices = new Map();
  let weight = 0;
  const colorIndex = (pair) => {
    if (!pair) return -1;
    const key = pair.join("/");
    if (!indices.has(key)) {
      indices.set(key, palette.length);
      palette.push(pair);
    }
    return indices.get(key);
  };
  const add = (y, x, width, role, text = "", runs = []) => {
    lines.push([y, x, width, role, text, ...(runs.length ? [runs] : [])]);
  };
  const text = (node) =>
    captureReadingRuns(node).map(([value, reference]) => [
      value,
      colorIndex(Array.isArray(reference) ? reference : colors.get(reference)),
    ]);
  const rowText = (node, role, depth, column = null) => {
    const source = role === 1;
    let row = "",
      runs = [],
      cells = 0,
      sourceCells = 0,
      lastColor = -2;
    const flush = () => {
      const indent = source ? (row.match(/^ */u)?.[0].length ?? 0) : depth * 2;
      add(weight, column?.x ?? (source ? 0 : indent), column?.width ?? cells, role, row, runs);
      row = "";
      runs = [];
      cells = 0;
      sourceCells = 0;
      lastColor = -2;
      if (!column) weight++;
    };
    for (const [chunk, color] of text(node))
      for (const char of chunk) {
        if (char === "\r") continue;
        if (char === "\n") {
          flush();
          continue;
        }
        const expanded = char === "\t" ? " ".repeat(4 - (sourceCells % 4)) : char;
        for (const glyph of expanded) {
          const width = widthOf(glyph);
          sourceCells += width;
          // Indentation is already present in the glyph string; x only records
          // the logical contour used by old readers and coarse fallback.
          row += glyph;
          cells += width;
          if (color !== lastColor) {
            runs.push([glyph.length, color]);
            lastColor = color;
          } else if (runs.length) runs.at(-1)[0] += glyph.length;
        }
      }
    if (row || source) flush();
    if (!column) weight += source ? 1 : 2;
  };
  const visit = (node, depth = 0) => {
    if (skip.has(node.tagName) || attr(node, "hidden") !== undefined) return;
    if (attr(node, "data-inline-app-height") !== undefined) {
      const title = (node.childNodes ?? []).find((n) =>
        (attr(n, "class") ?? "").includes("inline-app-title"),
      );
      if (title) rowText(title, 2, depth);
      weight += (Number(attr(node, "data-inline-app-height")) || 420) / 12;
      add(weight, 0, 0, 0, "");
      weight += 2;
      return;
    }
    if (/^(td|th)$/u.test(node.tagName ?? "") && node.parentNode?.tagName === "tr") {
      const cells = node.parentNode.childNodes.filter((child) => /^(td|th)$/u.test(child.tagName ?? ""));
      const index = cells.indexOf(node),
        count = Math.max(1, cells.length);
      rowText(node, 3, 0, { x: Math.round((index * 100) / count), width: Math.floor(90 / count) });
      if (index === count - 1) weight += 2;
      return;
    }
    if (node.tagName === "tr") {
      const cells = (node.childNodes ?? []).filter((child) => /^(td|th)$/u.test(child.tagName ?? ""));
      cells.forEach((child, index) =>
        rowText(child, 3, 0, {
          x: Math.round((index * 100) / cells.length),
          width: Math.floor(90 / cells.length),
        }),
      );
      weight += 2;
      return;
    }
    if (
      node.tagName === "li" &&
      node.childNodes?.some((child) => /^(p|pre|ul|ol|div|details)$/u.test(child.tagName ?? ""))
    ) {
      // A list item may contain a complete highlighted block. Flattening it as
      // prose destroys code newlines/roles and concatenates following children.
      let inline = [];
      const flush = () => {
        if (inline.length) rowText({ childNodes: inline }, 0, depth);
        inline = [];
      };
      for (const child of node.childNodes) {
        if (/^(p|pre|ul|ol|div|details)$/u.test(child.tagName ?? "")) {
          flush();
          visit(child, depth);
        } else if (child.nodeName !== "#text" || child.value.trim()) inline.push(child);
      }
      flush();
      return;
    }
    if (/^(p|pre|code|li|summary|h[1-6])$/u.test(node.tagName ?? "")) {
      const start = weight;
      rowText(node, /^(pre|code)$/u.test(node.tagName) ? 1 : /^h/u.test(node.tagName) ? 2 : 0, depth);
      if (node.tagName === "pre" || (node.tagName === "code" && node.parentNode?.tagName === "pre"))
        blocks.push([start, weight - 1]);
      return;
    }
    const cls = attr(node, "class") ?? "";
    if (/\bmx-r\b/u.test(cls)) {
      const cells = (node.childNodes ?? []).filter((child) =>
        /\bmx-(?:cell|rowhead|colhead)\b/u.test(attr(child, "class") ?? ""),
      );
      cells.forEach((child, index) =>
        rowText(child, 3, 0, {
          x: Math.round((index * 100) / Math.max(1, cells.length)),
          width: Math.floor(90 / Math.max(1, cells.length)),
        }),
      );
      weight += 2;
      return;
    }
    if (
      attr(node, "data-dg-node") !== undefined ||
      /\b(?:xt-row|tl-multi-event|tl-event|sw-step|sw-note|sw-state|bl-row|gg-bar|mx-cell|mx-rowhead|mx-colhead)\b/u.test(
        cls,
      )
    ) {
      rowText(node, 3, Number(attr(node, "data-tree-depth")) || depth);
      return;
    }
    for (const child of node.childNodes ?? [])
      visit(child, depth + (/^(ul|ol)$/u.test(node.tagName ?? "") ? 1 : 0));
  };
  nodes.forEach((node) => visit(node));
  return {
    version: 4,
    weight: Math.max(1, weight),
    palette,
    images,
    blocks,
    lines,
  };
}
