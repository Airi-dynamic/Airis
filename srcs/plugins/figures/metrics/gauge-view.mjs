import { diagramViewOutput } from "../relations/diagram.mjs";
import { prepareGaugeIR } from "./gauge-ir.mjs";
import { annotatedTextOutput, compileAnnotatedText } from "../../dsl/syntax/dsl-inline.mjs";
import { proseOutput } from "../../dsl/presentation/dsl-rendering.mjs";
import { renderTailProse } from "../../markdown/tail-prose.mjs";

export function gaugeLegend(out) {
  return [
    ["gg-dot-demo", "●", "游标指向对象的当前值。"],
    ["gg-tick-demo", "│", "标出轴的端点或阈值。"],
    ["ch-bk-demo", "└──┘", "括号覆盖同一含义的数值区间。"],
    ["gg-value-demo", "63", "游标旁标出轴上的实际数值。"],
    ["xt-type", "名字", "刻度或游标对应的对象。"],
    ["xt-note", "注释", "说明此位置的条件或含义。"],
    ["lg-hotrow", "重点", "粉色标记指出关键刻度或游标。"],
  ].map(([className, text, description]) => [
    out.element("span", { class: className }, [out.text(text)]),
    description,
  ]);
}

/** The accepted numeric IR supplies the same real values and projection as
 * the old gauge. Cards, marks and ranges are independently addressed native
 * records; their geometry is produced by the common private work lifecycle. */
export function gaugeViewOutput(value, out, allocate) {
  const model = prepareGaugeIR(value),
    el = out.element,
    empty = compileAnnotatedText("", { role: "prose" }),
    nodes = [];
  const project = (value) =>
      model.scale === "log"
        ? Math.log1p(Math.max(0, value - model.domain.min))
        : Math.max(0, value - model.domain.min),
    maximum = project(model.domain.max),
    percent = (value) => Math.max(0, Math.min(100, (project(value) / maximum) * 100));
  model.items.forEach((entry, ordinal) => {
    const key = "g" + ordinal,
      position = percent(entry.value),
      item = entry.label;
    nodes.push({
      id: "@gauge-card:" + key,
      label: item.text,
      item,
      rawValue: entry.valueText,
      nativeClass: "gg-card",
      attributes: item.annotations,
      details: [],
      hot: item.hot,
      gauge: { kind: "card", key, position },
    });
    nodes.push({
      id: "@gauge-marker:" + key,
      label: empty,
      nativeClass: "gg-marker",
      markerKind: entry.kind,
      attributes: { sources: [] },
      details: [],
      focusable: false,
      hot: item.hot,
      gauge: { kind: "marker", key, position },
    });
  });
  model.spans.forEach((entry, ordinal) => {
    const item = entry.label;
    nodes.push({
      id: "@gauge-span:s" + ordinal,
      label: item.text,
      item,
      rawValue: entry.startText + "–" + entry.endText,
      nativeClass: "gg-span gg-range-label",
      attributes: item.annotations,
      details: [],
      hot: item.hot,
      gauge: { kind: "span", key: "s" + ordinal, start: percent(entry.start), end: percent(entry.end) },
    });
  });
  for (let tick = 0; tick <= 4; tick++) {
    const fraction = tick / 4;
    const value =
      model.scale === "log"
        ? model.domain.min + Math.expm1(fraction * maximum)
        : model.domain.min + fraction * (model.domain.max - model.domain.min);
    const label =
      tick === 0
        ? model.domain.minText
        : tick === 4
          ? model.domain.maxText
          : String(
              Number(
                value.toPrecision(
                  Math.min(
                    15,
                    Math.max(
                      4,
                      Math.ceil(
                        Math.log10(Math.max(1, Math.abs(value)) / (model.domain.max - model.domain.min)),
                      ) + 4,
                    ),
                  ),
                ),
              ),
            );
    nodes.push({
      id: "@gauge-scale:" + tick,
      label: compileAnnotatedText(label, { role: "prose" }),
      nativeClass: "gg-scale",
      attributes: { sources: [] },
      details: [],
      hot: false,
      focusable: false,
      gauge: { kind: "scale", key: "scale" + tick, position: fraction * 100 },
    });
  }
  const inline = (text) => annotatedTextOutput(text, {}, out),
    hot = () => el("span", { class: "xt-hot", "aria-hidden": "true" }, [out.text("★")]);
  const figure = diagramViewOutput(
    {
      id: allocate("figure", "figure"),
      domain: "scale",
      nativeClass: "xt gauge",
      profile: "topology",
      direction: "down",
      title: model.title,
      regionLabel: `${model.axis.source}；数值域 ${model.domain.minText} 到 ${model.domain.maxText}；${model.scale === "log" ? "log1p" : "线性"}刻度`,
      heading: compileAnnotatedText("数值标尺 · " + model.title, { role: "prose" }),
      nodes,
      edges: [],
      groups: [
        {
          id: "@gauge-axis-label",
          label: model.axis,
          nativeClass: "gg-axis-caption",
          labelClass: "gg-axis-head",
          attributes: { sources: [] },
        },
      ],
    },
    out,
    allocate,
    {
      nodeKey: false,
      legend: gaugeLegend(out),
      groupLabel: (group) => [
        inline(group.label),
        ...(model.scale === "log"
          ? [el("br"), el("small", {}, [out.text("对数刻度（log1p）：距离按 ln(1 + 数值 − 起点) 排列")])]
          : []),
      ],
      nodeBody: (node, detail) => {
        if (node.gauge.kind === "scale") return [el("span", {}, [inline(node.label)])];
        if (node.gauge.kind === "marker")
          return [
            el("i", { class: node.markerKind === "mark" ? "gg-dot" : "gg-tick", "aria-hidden": "true" }),
          ];
        if (node.gauge.kind === "span")
          return [
            el("div", { class: "gg-range-content" }, [
              el("span", { class: "gg-span-range" }, [out.text(node.rawValue)]),
              node.hot ? hot() : null,
              el("span", { class: "gg-range-description" }, [inline(node.item.text)]),
              node.item.ret ? el("span", { class: "xt-ret" }, [inline(node.item.ret)]) : null,
            ]),
            detail.body,
          ];
        return [
          el("span", { class: "gg-value" }, [out.text(node.rawValue)]),
          el("span", { class: "gg-description" }, [
            el("span", { class: "gg-item-label" }, [node.hot ? hot() : null, inline(node.item.text)]),
            node.item.type
              ? el("span", { class: "gg-name" }, [annotatedTextOutput(node.item.type, { role: "code" }, out)])
              : null,
            node.item.ret ? el("span", { class: "gg-sub" }, [inline(node.item.ret)]) : null,
          ]),
          detail.body,
        ];
      },
    },
  );
  return model.prose.length
    ? el("section", { class: "gauge-document" }, [
        figure,
        el("section", { class: "gauge-tail xt" }, [
          renderTailProse(model.prose, (text) => proseOutput(text, out), out),
        ]),
      ])
    : figure;
}
