import { escapeHtml as escape } from "../../src/shared/escape-html.mjs";
/** Build-only code presentation. No extra token nodes or browser highlighter.
 * Skip script/style raw text, and only compact spans inside Shiki pre elements. */
const attr = (tag, name) => new RegExp(`\\s${name}="([^"]*)"`, "i").exec(tag)?.[1] ?? "";
const terminals = new Set([
  "sh",
  "shell",
  "shellscript",
  "bash",
  "zsh",
  "fish",
  "powershell",
  "pwsh",
  "bat",
  "cmd",
  "console",
  "shellsession",
  "session",
  "log",
]);
import { prepareSourceRanges } from "../content/prepare-source-ranges.mjs";
import { reserveCodePaletteRule, CODE_TOKEN_CLASS_SOURCE } from "./code-palette.mjs";
export const CODE_HTML_VERSION = 13;
const preparedMarker = `id="airi-code-palette" data-code-version="${CODE_HTML_VERSION}"`;
export const isCodeHtmlPrepared = (html) => html.includes(preparedMarker);
export const tokenRules = (rules, name) => {
  const declarations = rules
    .split(";")
    .filter(Boolean)
    .map((rule) => {
      const colon = rule.indexOf(":");
      return [rule.slice(0, colon).trim(), rule.slice(colon + 1).trim()];
    });
  const rootPalette = declarations.some(([key]) => /^--shiki-.*-bg$/.test(key));
  const classic = declarations
    .filter(([key]) => !key.startsWith("--shiki-instrument-"))
    .map(([key, value]) => `${key}:${value}`)
    .join(";");
  // Resolve Plus palettes in the stylesheet, not through two extra inherited
  // custom properties on every token in a multi-megabyte chapter.
  return (
    `.${name}{${classic}}` +
    ["light", "dark"]
      .map((mode) => {
        const prefix = `--shiki-instrument-${mode}`;
        const properties = declarations.flatMap(([key, value]) => {
          const property =
            key === prefix ? "color" : key.startsWith(prefix + "-") ? key.slice(prefix.length + 1) : "";
          return ["color", "font-style", "font-weight", "text-decoration"].includes(property)
            ? [
                `${property}:${value}`,
                ...(rootPalette && property === "color" ? [`--code-ink:${value}`] : []),
              ]
            : [];
        });
        return properties.length
          ? `:is(.code-${mode}.${name},.code-${mode} .${name},html[data-theme="${mode}"] .review-diff .${name}){${properties.join(";")}}`
          : "";
      })
      .join("")
  );
};
// Indentation is part of the authored reading projection, including when
// the interactive editor is still cold or its viewport has been released.
function addIndentGuides(block) {
  const rows = [...block.matchAll(/<span\b[^>]* data-code-line="[\d–]+"[^>]*>/gu)];
  if (!rows.length || block.includes(" data-code-indent")) return block;
  const indents = rows.map((row, index) => {
    const end = rows[index + 1]?.index ?? block.length;
    const text = block.slice(row.index + row[0].length, end).replace(/<[^>]+>/gu, "");
    let columns = 0;
    for (const char of text) {
      if (char === " ") columns++;
      else if (char === "\t") columns += 4 - (columns % 4);
      else if (char === "\r" || char === "\n") return -1;
      else return columns;
    }
    return -1;
  });
  let above = -1,
    below = 0,
    cursor = 0;
  const output = [];
  for (const [index, row] of rows.entries()) {
    const indent = indents[index];
    let guides;
    if (indent >= 0) {
      above = indent;
      guides = Math.ceil(indent / 4);
    } else {
      if (below <= index) {
        below = index + 1;
        while (below < indents.length && indents[below] < 0) below++;
      }
      const next = indents[below];
      guides =
        above < 0 || next === undefined
          ? 0
          : above === next
            ? Math.ceil(above / 4)
            : 1 + Math.floor(Math.min(above, next) / 4);
    }
    let tag = row[0];
    if (guides) {
      const style = attr(tag, "style");
      tag = style
        ? tag.replace(/ style="[^"]*"/u, ` data-code-indent style="${style};--code-indent:${guides}"`)
        : tag.replace(/>$/u, ` data-code-indent style="--code-indent:${guides}">`);
    }
    output.push(block.slice(cursor, row.index), tag);
    cursor = row.index + row[0].length;
  }
  output.push(block.slice(cursor));
  return output.join("");
}
// One generated gutter per block, not a layout box/pseudo-element per source line.
const addGutter = (block) => {
  if (
    !/^<pre\b(?:[^"'<>]|"[^"]*"|'[^']*')*data-code-surface="editor"/.test(block) ||
    block.includes("data-code-gutter=")
  )
    return block;
  const numbers = [...block.matchAll(/<span\b(?:[^"'<>]|"[^"]*"|'[^']*')*data-code-line="([\d–]+)"/g)].map(
    (m) => m[1],
  );
  const width = numbers.reduce((max, label) => Math.max(max, label.length), 4);
  return block.replace(/<code\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/, (tag) => {
    const style = attr(tag, "style"),
      rule = `--code-gutter-width:${width}ch`;
    const sized = style
      ? tag.replace(/style="[^"]*"/, `style="${escape(style + ";" + rule)}"`)
      : tag.replace(/>$/, ` style="${rule}">`);
    return sized.replace(/>$/, ` data-code-gutter="${numbers.join("&#10;")}">`);
  });
};

export function prepareCodeHtml(
  html,
  { palette: suppliedPalette, emitPalette = true, lockedPalette = false } = {},
) {
  if (isCodeHtmlPrepared(html)) return html;
  if (html.includes('id="airi-code-palette"')) {
    // Upgrade cached render output without discarding its deduplicated palette.
    return prepareSourceRanges(
      html
        .replace(
          /<(?:script|style)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>[\s\S]*?<\/(?:script|style)>|<pre\b(?:[^"'<>]|"[^"]*"|'[^']*')*>[\s\S]*?<\/pre>/gi,
          (block) => addIndentGuides(addGutter(block)),
        )
        .replace(
          /(<style id="airi-code-palette"(?:[^"'<>]|"[^"]*"|'[^']*')*>)([\s\S]*?)(<\/style>)/,
          (_, open, css, close) =>
            open +
            css.replace(
              new RegExp("\\.(" + CODE_TOKEN_CLASS_SOURCE + ")\\{([^}]*)\\}", "g"),
              (_, name, rules) => tokenRules(rules, name),
            ) +
            close,
        )
        .replace(/id="airi-code-palette"(?: data-code-version="\d+")?/, preparedMarker),
    );
  }
  const palette = suppliedPalette ?? new Map(),
    sections = [],
    sourceFenceEnd = /\s*<\/section\b/iy,
    internedTags = new Map();
  const intern = (tag) => {
    const cached = internedTags.get(tag);
    if (cached !== undefined) return cached;
    const original = tag;
    const style = attr(tag, "style");
    if (!style.includes("--shiki-")) return tag;
    const rules = style
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    const colors = rules.filter((s) => s.startsWith("--shiki-")).join(";");
    if (!palette.has(colors)) {
      if (lockedPalette) throw Error("unplanned code palette entry");
      reserveCodePaletteRule(palette, colors);
    }
    const styledFont = rules.some((rule) => {
      const match =
        /^--shiki-instrument-(?:light|dark)-(?:font-style|font-weight|text-decoration):\s*(.+)$/.exec(rule);
      return match && !["normal", "none", "inherit", "400"].includes(match[1].trim());
    });
    const name = palette.get(colors) + (styledFont ? " airi-code-font" : ""),
      rest = rules.filter((s) => !s.startsWith("--shiki-")).join(";");
    tag = tag.replace(/\sstyle="[^"]*"/i, rest ? ` style="${escape(rest)}"` : "");
    const result = /\sclass="/i.test(tag)
      ? tag.replace(/(\sclass=")([^"]*)"/i, (_, a, b) => `${a}${b} ${name}"`)
      : tag.replace(/>$/, ` class="${name}">`);
    // Shiki emits the same small set of styled opening tags for millions of
    // tokens. A bounded, page-local memo avoids splitting and classifying the
    // same declarations repeatedly, without retaining arbitrary author tags.
    // Content-defined names stay identical across independent unit palettes.
    if (original.length <= 4096) {
      if (internedTags.size >= 1024) internedTags.delete(internedTags.keys().next().value);
      internedTags.set(original, result);
    }
    return result;
  };
  html = html.replace(
    /<(?:script|style)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>[\s\S]*?<\/(?:script|style)>|<\/?section\b(?:[^"'<>]|"[^"]*"|'[^']*')*>|<pre\b(?:[^"'<>]|"[^"]*"|'[^']*')*>[\s\S]*?<\/pre>|<span\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi,
    (block, offset, source) => {
      if (/^<span\b/i.test(block)) return intern(block);
      if (/^<section\b/i.test(block)) {
        sections.push(
          /\bsource-context\b/u.test(attr(block, "class"))
            ? {
                range: attr(block, "data-range"),
                labels: attr(block, "data-source-line-labels"),
                verified: attr(block, "data-source-status") !== "unverified",
              }
            : null,
        );
        return block.replace(/\sdata-source-line-labels="[^"]*"/u, "");
      }
      if (/^<\/section/i.test(block)) {
        sections.pop();
        return block;
      }
      if (
        !/^<pre\b/i.test(block) ||
        !/\b(?:astro-code|shiki)\b/.test(attr(block.slice(0, block.indexOf(">") + 1), "class"))
      )
        return block;
      const opening = block.slice(0, block.indexOf(">") + 1);
      const lang = attr(opening, "data-language") || "text";
      const kind = terminals.has(lang.toLowerCase()) ? "terminal" : "editor";
      // Context binds its main excerpt as the closing child of the section.
      // An example fence inside the explanatory prose keeps its own gutter.
      sourceFenceEnd.lastIndex = offset + block.length;
      const context = sections.at(-1) && sourceFenceEnd.test(source) ? sections.at(-1) : null;
      const range = /^L(\d+)(?:\s*[-–:]\s*L?(\d+))?$/u.exec(context?.range ?? "");
      const labels = (context?.labels ?? "").split(",");
      const rows = [
        ...block.matchAll(
          /<span\b(?:[^"'<>]|"[^"]*"|'[^']*')*class="[^"]*\bline\b[^"]*"(?:[^"'<>]|"[^"]*"|'[^']*')*>/g,
        ),
      ];
      const lines = rows.length;
      // Shiki may retain a terminal empty row. Only label the rows owned by
      // the excerpt, and prefer its verified mapping for shortened excerpts.
      const tail = rows.at(-1);
      const emptyTail =
        tail &&
        !block
          .slice(tail.index + tail[0].length)
          .replace(/<[^>]*>/gu, "")
          .trim();
      const verified =
        (labels.length === lines || (labels.length + 1 === lines && emptyTail)) &&
        labels.every((label) => /^(?:[1-9]\d*|–)$/u.test(label));
      const extent = range ? Number(range[2] ?? range[1]) - Number(range[1]) + 1 : 0;
      const contiguous = extent > 0 && (extent === lines || (extent + 1 === lines && emptyTail));
      const realRange = kind === "editor" && context?.verified && (verified || contiguous);
      const meta = ` data-code-surface="${kind}" data-code-numbering="${realRange ? "source" : "block"}"${context ? " data-code-context" : ""}`;
      block = block.replace(opening, opening.replace(/>$/, `${meta}>`));
      let line = 0;
      block = block.replace(/<(?:pre|span)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/g, (tag) => {
        // Static metadata avoids document-wide CSS counter invalidation on theme changes.
        if (kind === "editor" && /^<span\b/.test(tag) && /\bline\b/.test(attr(tag, "class"))) {
          const number = realRange
            ? verified
              ? (labels[line] ?? "–")
              : line < extent
                ? Number(range[1]) + line
                : "–"
            : line + 1;
          tag = tag.replace(/>$/, ` data-code-line="${number}">`);
          line++;
        }
        return intern(tag);
      });
      return addIndentGuides(addGutter(block));
    },
  );
  if (!palette.size) return html;
  if (!emitPalette) return prepareSourceRanges(html);
  const css = [...palette].map(([rules, name]) => tokenRules(rules, name)).join("");
  const sheet = `<style ${preparedMarker}>${css}</style>`;
  return prepareSourceRanges(
    html.includes("</head>") ? html.replace("</head>", () => `${sheet}</head>`) : sheet + html,
  );
}
