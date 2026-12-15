import { timeControlBody } from "./time-bar-view.mjs";
import { diagramViewOutput } from "../relations/diagram.mjs";
import { compileAnnotatedText, annotatedTextOutput } from "../../dsl/syntax/dsl-inline.mjs";
import { figureTime, figureTicks, figureTimeTick } from "../../../src/shared/figures/figure-time.mjs";
import { renderTailProse } from "../../markdown/tail-prose.mjs";
import { proseOutput } from "../../dsl/presentation/dsl-rendering.mjs";

/** Original intervals and constraints are independent native records. Their
 * time bars and highlighted bands are native paint members of the same scene;
 * no serialized full-model controller or complete SVG is delivered. */
export function timingViewOutput(model, out, allocate) {
  const code = (value) => compileAnnotatedText(value, { role: "prose" }),
    empty = code(""),
    unit = model.config.unit,
    fmt = (value) => figureTime(value, unit),
    used = new Set(model.nodes.map((node) => node.id)),
    generated = (prefix) => {
      let id = prefix;
      while (used.has(id)) id += ":";
      used.add(id);
      return id;
    },
    nodes = [],
    bands = [],
    objects = [];
  let minimum = Infinity,
    maximum = -Infinity;
  for (const node of model.nodes)
    for (const value of [node.start, node.end, node.at, node.until])
      if (Number.isFinite(value)) {
        minimum = Math.min(minimum, value);
        maximum = Math.max(maximum, value);
      }
  maximum = Math.max(minimum + 1, maximum);
  for (const [ordinal, node] of model.nodes.entries()) {
    if (node.type === "object") {
      objects.push({
        id: node.id,
        label: node.label,
        attributes: { ...node.annotations, ...node.attributes },
        nativeClass: "tm-object",
        timing: { kind: "object", ordinal },
      });
      continue;
    }
    const interval = node.type === "interval",
      timeLabel = interval
        ? `${fmt(node.start)}–${fmt(node.end)}`
        : node.until === undefined
          ? fmt(node.at)
          : `${fmt(node.at)}–${fmt(node.until)}`;
    nodes.push({
      id: node.id,
      label: node.label,
      details: [],
      hot: false,
      nativeClass: interval
        ? "tm-interval-label"
        : "tm-constraint" + (node.until === undefined ? " tm-point" : ""),
      timeLabel,
      startLabel: interval ? (unit === "date" ? fmt(node.start) : String(node.start)) : "",
      endLabel: interval ? (unit === "date" ? fmt(node.end) : String(node.end)) : "",
      timing: {
        kind: interval ? "interval" : "constraint",
        ordinal,
        ...(interval
          ? { parent: node.parent, start: node.start, end: node.end }
          : {
              at: node.at,
              ...(node.until === undefined ? {} : { until: node.until }),
              ...(node.attributes.from ? { from: node.attributes.from, to: node.attributes.to } : {}),
            }),
      },
      attributes: {
        ...node.annotations,
        ...node.attributes,
        ...(interval ? { color: node.attributes.color || "operation" } : {}),
        note: code(
          `原始区间：${timeLabel}${node.annotations.note?.source ? "；" + node.annotations.note.source : ""}`,
        ),
      },
    });
    if (!interval && node.until !== undefined)
      bands.push({
        id: generated("@timing-band:" + node.id),
        label: empty,
        nativeClass: "tm-band",
        attributes: { sources: [], color: node.attributes.color || "warning" },
        timing: { kind: "band", point: node.id },
      });
  }
  const figure = diagramViewOutput(
    {
      id: allocate("figure", "figure"),
      domain: "intervals",
      nativeClass: "tm-figure",
      profile: "topology",
      direction: "right",
      title: model.title,
      heading: code("时间区间图 · " + model.title),
      nodes,
      edges: [],
      groups: [
        ...bands,
        ...objects,
        {
          id: generated("@timing-axis"),
          label: code(unit === "date" ? "UTC 日期" : unit),
          attributes: { sources: [] },
          nativeClass: "tm-caption",
          timing: { kind: "axis", min: minimum, max: maximum, unit },
        },
        ...figureTicks(minimum, maximum, unit).map((time, ordinal) => ({
          id: generated("@timing-tick:" + ordinal),
          label: code(figureTimeTick(time, unit)),
          attributes: { sources: [] },
          nativeClass: "tm-caption",
          timing: { kind: "tick", time, ordinal },
        })),
      ],
    },
    out,
    allocate,
    {
      nodeKey: false,
      nodeTabindex: 0,
      nodeDetailSurface: () => true,
      memberBrowser: "查看区间与约束",
      nodeBody: (node, detail) =>
        node.timing.kind === "interval"
          ? timeControlBody(node, detail, out, [
              out.element("small", { class: "tm-time" }, [out.text(node.timeLabel)]),
            ])
          : [
              out.element("div", { class: "dg-node-heading" }, [
                out.element("div", { class: "dg-node-titles" }, [
                  node.timing.kind === "constraint" && node.timing.until === undefined
                    ? out.element("small", { class: "tm-time" }, [out.text(node.timeLabel)])
                    : null,
                  out.element("div", { class: "dg-node-label" }, [annotatedTextOutput(node.label, {}, out)]),
                ]),
                detail.body,
              ]),
            ],
      legend: [
        [out.text("时间比例"), "按时间轴读取区间的开始、结束和持续时间。"],
        [out.text("窄区间"), "短区间仍按时间比例绘制。悬停或聚焦区间端点可查看完整时段和来源。"],
        [out.text("约束"), "底色覆盖约束时段，虚线标出约束时刻，箭头指向受约束的对象。"],
      ],
    },
  );
  return model.prose?.length
    ? out.element("section", { class: "timing-document" }, [
        figure,
        out.element("section", { class: "tm-tail xt" }, [
          renderTailProse(model.prose, (value) => proseOutput(value, out), out),
        ]),
      ])
    : figure;
}
