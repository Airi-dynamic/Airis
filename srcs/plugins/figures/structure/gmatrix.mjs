import { dslDetailIconOutput } from "../../../src/shared/dsl/dsl-detail-control.mjs";
import { readerCopy } from "../../../src/shared/reader/reader-copy.mjs";
import { diagramViewOutput } from "../relations/diagram.mjs";
import { compileAnnotatedText } from "../../dsl/syntax/dsl-inline-model.mjs";
import { annotatedTextOutput } from "../../dsl/syntax/dsl-inline.mjs";
import { proseOutput } from "../../dsl/presentation/dsl-rendering.mjs";
import { renderTailProse } from "../../markdown/tail-prose.mjs";
import { prepareGmatrixIR } from "./gmatrix-ir.mjs";
import { htmlOutput, hastOutput } from "../../domain/web-output.mjs";
import { createLocalWebIdentities } from "../../../compiler/kernel/web-identity.ts";
export { parseGmatrix, validateGmatrixModel } from "./gmatrix-model.mjs";

function legend(out) {
  const el = out.element,
    text = out.text;
  return [
    [
      el("span", { class: "gm-name-demo" }, [text("G "), el("i", {}, [text("(k+m)×k")])]),
      "标题给出矩阵名、行列数和用途。",
    ],
    [el("span", { class: "gm-brack-demo" }, [text("⎡⎣ ⎤⎦")]), "矩阵的每一横排是一行。"],
    [el("span", { class: "xt-note" }, [text("行含义")]), "说明该行对应的数据或计算步骤。"],
    [el("span", { class: "gm-op-demo" }, [text("·")]), "运算符连接相邻矩阵。"],
    [el("span", { class: "lg-hotrow" }, [text("重点行")]), "粉色标记指出推导中的关键行。"],
    [
      el("span", { class: "dsl-detail-demo", "aria-hidden": "true" }, [dslDetailIconOutput(out)]),
      readerCopy.detailHelp,
    ],
  ];
}
function gmatrixOutput(value, out, allocate) {
  const model = prepareGmatrixIR(value),
    el = out.element,
    empty = compileAnnotatedText("", { role: "code" }),
    nodes = [],
    groups = [];
  const inline = (value) => annotatedTextOutput(value, {}, out);
  const node = (id, label, nativeClass, gmatrix, attributes = { sources: [] }) =>
    nodes.push({ id, label, nativeClass, gmatrix, attributes, details: [], focusable: false });
  model.flow.forEach((item, flow) => {
    if (item.kind === "op") {
      node("@matrix-operator:" + flow, compileAnnotatedText(item.glyph, { role: "code" }), "gm-op", {
        kind: "operator",
        flow,
      });
      return;
    }
    groups.push({
      id: "@matrix:" + item.id,
      label: item.name,
      name: item.name,
      shape: item.shape.text,
      description: item.label,
      attributes: item.annotations,
      nativeClass: "gm-header",
      labelClass: "gm-name",
      gmatrix: { kind: "matrix", flow, rows: item.rows.length, columns: item.rows[0].cells.length },
    });
    item.rows.forEach((row, index) => {
      const id = item.id + ":" + (index + 1),
        coordinate = { flow, row: index };
      row.cells.forEach((cell, column) =>
        node("@matrix-cell:" + id + ":" + (column + 1), cell, "gm-cell", {
          kind: "cell",
          ...coordinate,
          column,
        }),
      );
      if (row.meaning.source)
        node("@matrix-meaning:" + id, row.meaning, "gm-rownotes", { kind: "meaning", ...coordinate });
      if (row.annotations.sources.length || row.annotations.note)
        node(
          "@matrix-detail:" + id,
          empty,
          "gm-row-detail",
          { kind: "detail", ...coordinate },
          row.annotations,
        );
      if (row.hot)
        groups.push({
          id: "@matrix-hot:" + id,
          label: empty,
          attributes: { sources: [] },
          nativeClass: "gm-row is-hot gm-hot-row",
          gmatrix: { kind: "hot-row", ...coordinate },
        });
    });
  });
  const figure = diagramViewOutput(
    {
      id: allocate?.("figure", "figure"),
      domain: "mathmatrix",
      nativeClass: "xt gmatrix",
      profile: "topology",
      direction: "right",
      title: model.title,
      heading: compileAnnotatedText("数学矩阵 · " + model.title, { role: "prose" }),
      nodes,
      groups,
      edges: [],
    },
    out,
    allocate,
    {
      nodeKey: false,
      legend: legend(out),
      nodeBody: (node, detail) =>
        node.gmatrix.kind === "detail"
          ? [detail.body]
          : node.gmatrix.kind === "meaning"
            ? [el("i", { class: "xt-note" }, [inline(node.label)])]
            : [inline(node.label)],
      groupLabel: (group) =>
        group.gmatrix.kind === "matrix"
          ? [
              el("b", {}, [inline(group.name)]),
              el("i", {}, [inline(group.shape)]),
              el("small", {}, [inline(group.description)]),
            ]
          : [],
    },
  );
  // Prose follows the camera as ordinary reading content; it must never be
  // swallowed by the atomic figure or shifted with its horizontal position.
  if (!model.prose.length) return figure;
  return el("section", { class: "gmatrix-document" }, [
    figure,
    el("section", { class: "gmatrix-tail xt gmatrix" }, [
      renderTailProse(model.prose, (value) => proseOutput(value, out), out),
    ]),
  ]);
}

export function renderGmatrixModel(model) {
  return gmatrixOutput(model, htmlOutput);
}
export function lowerGmatrixWeb(model) {
  return gmatrixOutput(model, hastOutput, createLocalWebIdentities());
}
