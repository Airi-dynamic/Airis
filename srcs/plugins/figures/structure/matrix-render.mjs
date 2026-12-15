export { parseMatrix, validateMatrixModel } from "./matrix.mjs";
import { prepareMatrixIR } from "./matrix-ir.mjs";
import { sourcesInlineOutput, sourceToggleOutput } from "../../dsl/syntax/dsl-annotations.mjs";
import { annotatedTextOutput, protectDslInlineCode } from "../../dsl/syntax/dsl-inline.mjs";
import { blockHeaderOutput, proseOutput } from "../../dsl/presentation/dsl-rendering.mjs";
import { renderTailProse } from "../../markdown/tail-prose.mjs";
import { htmlOutput, hastOutput } from "../../domain/web-output.mjs";

function legend(out) {
  const sample = (cls, text) => out.element("span", { class: cls }, [out.text(text)]);
  return [
    [sample("mx-colhead-demo", "列头"), "这一列使用的比较维度。"],
    [sample("mx-rowhead-demo", "行头"), "这一行的对象或场景。"],
    [sample("xt-ret", "判定"), "行对象在该列条件下的结果。"],
    [sample("lg-hotrow", "重点"), "粉色标记指出关键单元格。"],
    [out.join([sample("xt-file", "file.cpp"), sample("xt-loc", "L120")]), "该单元格引用的文件与行号。"],
    [sample("xt-note", "注释"), "解释该单元格的条件或背景。"],
    [annotatedTextOutput("`ADD_REPLICA`", { matrix: true }, out), "蓝色方角标示常量或枚举名。"],
    [annotatedTextOutput("`AddReplicaReq`", { matrix: true }, out), "圆角标签标示类型名。"],
    [annotatedTextOutput("`prepare()`", { matrix: true }, out), "粉色下沿标示含有调用的表达式。"],
    [
      annotatedTextOutput("`42`", { matrix: true }, out),
      "虚线边框标示字面值。字段和普通运算式使用灰色标签。",
    ],
  ];
}
// Static legends have no owner coordinates or IDs and can be reused.
const legends = new Map();
function matrixLegend(out) {
  if (out === hastOutput) return legend(out); // HAST consumers may mutate their tree.
  if (!legends.has(out)) legends.set(out, legend(out));
  return legends.get(out);
}
export function matrixColumnLayout(value) {
  const ir = prepareMatrixIR(value);
  const compactColumns = ir.columns.map(() => true);
  let hasSources = Boolean(ir.corner.sources.length || ir.columns.some((item) => item.sources.length));
  for (const row of ir.rows) {
    hasSources ||= row.head.sources.length > 0;
    for (const band of row.bands)
      for (let column = 0; column < band.length; column++) {
        const item = band[column];
        if (item === null) continue;
        hasSources ||= item.sources.length > 0;
        if (compactColumns[column])
          compactColumns[column] =
            !item.comment &&
            !item.result &&
            /^(`?)(?:[+-]?(?:\d+(?:\.\d+)?|0[xX][\da-fA-F]+)|—|-)\1$/u.test(item.text.source.trim());
      }
  }
  const allCompact = compactColumns.every(Boolean);
  return {
    compactColumns,
    allCompact,
    hasSources,
    tracks: [
      allCompact ? "minmax(min-content, auto)" : "minmax(min-content, max-content)",
      ...compactColumns.map((compact) =>
        compact ? "minmax(min-content, max-content)" : "minmax(min-content, auto)",
      ),
    ].join(" "),
  };
}

function matrixFrame(out, { tracks, columns, layout = "", title, caption, rows, prose }) {
  const el = out.element;
  return el(
    "div",
    {
      class: "custom-block xt matrix",
      "data-native-structure": "matrix",
      style: "--mx-cols:" + columns + (tracks ? ";--mx-tracks:" + tracks : ""),
    },
    [
      caption,
      el("div", { class: "mx-scroll" }, [
        el("div", { class: "mx-grid" + layout, role: "table", "aria-label": title }, rows),
      ]),
      prose,
    ],
  );
}

export function lowerMarkdownTable(state, node) {
  const el = hastOutput.element;
  const columns = node.align?.length ?? node.children[0]?.children.length ?? 0;
  const rows = node.children.map((row, index) => {
    const header = index === 0;
    // GFM pads short rows and clips extra cells to the header's column count.
    const cells = Array.from({ length: columns }, (_, column) => {
      const cell = row.children[column];
      const align = node.align?.[column];
      const value = el(
        "div",
        {
          class: header ? "mx-colhead" : "mx-cell",
          role: header ? "columnheader" : "cell",
          tabindex: header ? "0" : undefined,
          "data-mx-column": column,
          style: align ? "text-align:" + align : undefined,
        },
        [el("span", {}, cell ? state.all(cell) : [])],
      );
      if (cell) state.patch(cell, value);
      return value;
    });
    const value = el("div", { class: header ? "mx-r mx-headrow" : "mx-r", role: "row" }, cells);
    state.patch(row, value);
    return value;
  });
  const result = matrixFrame(hastOutput, {
    columns: Math.max(0, columns - 1),
    rows,
  });
  state.patch(node, result);
  return state.applyData(node, result);
}

function matrixOutput(value, out) {
  const ir = prepareMatrixIR(value),
    layout = matrixColumnLayout(ir);
  const el = out.element,
    text = out.text;
  const inline = (value) => annotatedTextOutput(value, { matrix: true }, out);
  const hot = () => el("span", { class: "xt-hot", "aria-hidden": "true" }, [text("★")]);
  const sources = (it) => sourcesInlineOutput({ sources: it.sources }, "mx-sources", out);
  const suffix = (it) => [
    it.result ? el("span", { class: "xt-ret" }, [inline(it.result)]) : null,
    it.comment
      ? el("span", { class: "xt-note" }, [annotatedTextOutput(it.comment, { role: "comment" }, out)])
      : null,
    sources(it),
  ];
  const heading = (it) => [
    el("span", { class: "mx-heading-label" }, [it.hot ? hot() : null, inline(it.text)]),
    ...suffix(it),
  ];
  const headRow = el("div", { class: "mx-r mx-headrow", role: "row" }, [
    el("div", { class: "mx-rowhead mx-corner", role: "columnheader" }, [
      el("span", { class: "mx-axis-label" }, heading(ir.corner)),
    ]),
    ...ir.columns.map((it, column) =>
      el(
        "div",
        {
          class: "mx-colhead" + (layout.compactColumns[column] ? " mx-compact" : ""),
          role: "columnheader",
          tabindex: "0",
          "data-mx-column": column,
        },
        heading(it),
      ),
    ),
  ]);
  const bodyRows = ir.rows.map((row) => {
    const head = row.head;
    const headCell = el("div", { class: "mx-rowhead" + (head.hot ? " is-hot" : ""), role: "rowheader" }, [
      el("span", { class: "mx-heading-label" }, [head.hot ? hot() : null, inline(head.text)]),
      ...suffix(head),
    ]);
    const cells = ir.columns.map((_, column) => {
      const lines = row.bands.flatMap((band, index) => (band[column] ? [{ it: band[column], index }] : []));
      const dense = lines.some(({ it }) => {
        const prose = protectDslInlineCode(
          [it.text, it.result, it.comment]
            .filter(Boolean)
            .map((value) => value.source)
            .join(" "),
        ).text.replace(/\uE000+\d+\uE001/gu, "");
        if (prose.length >= 80) return true;
        let ideographs = 0;
        for (const character of prose)
          if (/[\p{Script=Han}]/u.test(character) && ++ideographs >= 24) return true;
        return false;
      });
      const compact = layout.compactColumns[column] ? " mx-compact" : "";
      return el(
        "div",
        {
          class: "mx-cell" + (!lines.length ? " mx-empty" : "") + compact + (dense ? " mx-prose-dense" : ""),
          role: "cell",
          "data-mx-column": column,
        },
        lines.map(({ it, index }) =>
          el(
            "div",
            {
              class: "mx-line" + (it.hot ? " is-hot" : ""),
              style: "grid-row:" + (index + 1),
            },
            [
              it.text.source
                ? el("span", { class: "xt-code" }, [it.hot ? hot() : null, inline(it.text)])
                : it.hot
                  ? hot()
                  : null,
              ...suffix(it),
            ],
          ),
        ),
      );
    });
    return el(
      "div",
      {
        class: "mx-r" + (row.bands.length > 1 ? " mx-banded" : ""),
        role: "row",
        style: "--mx-bands:" + row.bands.length,
      },
      [headCell, ...cells],
    );
  });
  const scalar = layout.compactColumns.some(Boolean);
  return matrixFrame(out, {
    columns: ir.columns.length,
    tracks: scalar ? layout.tracks : undefined,
    layout: (scalar ? " mx-scalar-layout" : "") + (layout.allCompact ? " mx-all-compact" : ""),
    title: ir.title,
    caption: el("div", { class: "xt-head" }, [
      blockHeaderOutput("比较表 · " + ir.title, matrixLegend(out), out),
      layout.hasSources ? sourceToggleOutput(out) : null,
    ]),
    rows: [headRow, ...bodyRows],
    prose: renderTailProse(ir.prose, (text) => proseOutput(text, out), out),
  });
}

export function renderMatrixModel(model) {
  return matrixOutput(model, htmlOutput);
}
export function lowerMatrixWeb(model) {
  return matrixOutput(model, hastOutput);
}
