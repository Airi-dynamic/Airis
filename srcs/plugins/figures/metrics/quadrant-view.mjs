import { diagramViewOutput } from "../relations/diagram.mjs";
import { annotatedTextOutput, compileAnnotatedText } from "../../dsl/syntax/dsl-inline.mjs";
import { proseOutput } from "../../dsl/presentation/dsl-rendering.mjs";
import { renderTailProse } from "../../markdown/tail-prose.mjs";

/** Keep the original analytic IR as the semantic producer. Each point, label
 * and axis caption becomes an independently addressed native record in the
 * common diagram window, rather than another complete JSON scene. */
export function quadrantViewOutput(model, out, allocate) {
  const el = out.element,
    text = out.text,
    code = (source) => compileAnnotatedText(source, { role: "prose" }),
    empty = code(""),
    used = new Set(model.nodes.map((node) => node.id)),
    generated = (base) => {
      let id = base,
        ordinal = 0;
      while (used.has(id)) id = base + ":" + ++ordinal;
      used.add(id);
      return id;
    },
    nodes = [],
    clusters = new Map();
  for (const [ordinal, point] of model.nodes.entries()) {
    const key = JSON.stringify([point.x, point.y]);
    let cluster = clusters.get(key);
    if (!cluster) {
      cluster = {
        id: generated("@quadrant-mark:" + point.id),
        point,
        ordinal,
        count: 0,
      };
      clusters.set(key, cluster);
    }
    cluster.count++;
  }
  for (const [ordinal, point] of model.nodes.entries()) {
    const cluster = clusters.get(JSON.stringify([point.x, point.y])),
      coordinates = code(`作者声明坐标：x = ${point.x}，y = ${point.y}`),
      note = point.annotations.note;
    nodes.push({
      id: point.id,
      label: point.label,
      details: [],
      hot: false,
      nativeClass: "qdr-label",
      attributes: {
        ...point.annotations,
        ...point.attributes,
        note: note
          ? code({
              ...coordinates,
              source: `${coordinates.source}  \n${note.source}`,
              nodes: [...coordinates.nodes, { kind: "break", hard: true }, ...note.nodes],
            })
          : coordinates,
      },
      quadrant: { kind: "label", point: point.id, marker: cluster.id, x: point.x, y: point.y, ordinal },
    });
  }
  for (const { id, point, ordinal, count } of clusters.values()) {
    nodes.push({
      id,
      label: empty,
      details: [],
      hot: false,
      nativeClass: "qdr-mark" + (count > 1 ? " qdr-cluster" : ""),
      focusable: false,
      attributes: { sources: [], color: count === 1 ? point.attributes.color || "operation" : "overview" },
      quadrant: { kind: "mark", point: point.id, x: point.x, y: point.y, ordinal, count },
    });
  }
  const names = ["top-left", "top-right", "bottom-left", "bottom-right"],
    defaults = ["X 低 · Y 高", "X 高 · Y 高", "X 低 · Y 低", "X 高 · Y 低"],
    colors = ["overview", "source", "operation", "structure"],
    captions = [
      ...names.map((name, index) => [name, model.config[name] || defaults[index], colors[index]]),
      ["y-axis", "↑ " + model.config["y-axis"].replace(/低\s*→\s*高/u, "低至高")],
      ["x-axis", model.config["x-axis"]],
      ["min-y", "0"],
      ["max-y", "1"],
      ["max-x", "1"],
    ];
  const figure = diagramViewOutput(
    {
      id: allocate("figure", "figure"),
      domain: "quadrant",
      nativeClass: "qdr-figure",
      profile: "topology",
      direction: "right",
      title: model.title,
      heading: code("象限图 · " + model.title),
      nodes,
      groups: captions.map(([slot, label, color]) => ({
        id: generated("@quadrant-caption:" + slot),
        label: code(label),
        nativeClass: names.includes(slot) ? "qdr-zone" : "qdr-caption",
        focusable: false,
        attributes: { sources: [], ...(color ? { color } : {}) },
        quadrant: { slot },
      })),
      edges: [],
    },
    out,
    allocate,
    {
      nodeKey: false,
      legend: [
        [text("坐标"), "用点的位置读取 X、Y 值。发生避让的标签以连线指回对应的坐标点。"],
        [text("原文序号"), "按序号对应点与标签。图内放不下的标签在右侧继续排列。"],
        [text("同坐标计数"), "数字表示该坐标上重合的点数。逐条查看对应标签可区分各点。"],
        [text("详情与导航"), "每条标签都有独立焦点。用详情按钮查看该点的说明和来源。"],
      ],
      nodeBody: (node, detail) =>
        node.quadrant.kind === "mark"
          ? [
              node.quadrant.count > 1
                ? el("span", { "data-search-ignore": true }, [text(String(node.quadrant.count))])
                : el("i", { "aria-hidden": "true" }),
            ]
          : [
              el("small", { class: "qdr-index", "data-search-ignore": true }, [
                text(String(node.quadrant.ordinal + 1)),
              ]),
              el("span", { class: "qdr-label-text" }, [annotatedTextOutput(node.label, {}, out)]),
              detail.body,
            ],
    },
  );
  return model.prose?.length
    ? el("section", { class: "quadrant-document" }, [
        figure,
        el("section", { class: "qdr-tail xt" }, [
          renderTailProse(model.prose, (value) => proseOutput(value, out), out),
        ]),
      ])
    : figure;
}
