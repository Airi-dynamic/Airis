import { dslGlyphOutput } from "../../dsl/presentation/dsl-glyphs.mjs";
import { diagramViewOutput } from "../relations/diagram.mjs";
import { compileAnnotatedText, annotatedTextOutput } from "../../dsl/syntax/dsl-inline.mjs";
import { figureShapeOutput } from "../../dsl/presentation/figure-shapes.mjs";
import { renderTailProse } from "../../markdown/tail-prose.mjs";
import { proseOutput } from "../../dsl/presentation/dsl-rendering.mjs";

/** Author objects keep their own addressable native heading. An independent
 * paint-only enclosure owns the containing group, so relations to an object
 * still end at its heading rather than at an arbitrary descendant or border. */
export function structureViewOutput(model, out, allocate) {
  const code = (value) => compileAnnotatedText(value, { role: "prose" }),
    empty = code(""),
    used = new Set(model.nodes.map((node) => node.id)),
    containers = new Map(),
    ordinal = new Map(model.nodes.map((node, at) => [node.id, at]));
  for (const node of model.nodes) {
    if (!node.parent || containers.has(node.parent)) continue;
    let id = "@structure-container:" + node.parent;
    while (used.has(id)) id += ":";
    used.add(id);
    containers.set(node.parent, id);
  }
  const byId = new Map(model.nodes.map((node) => [node.id, node]));
  const figure = diagramViewOutput(
    {
      id: allocate("figure", "figure"),
      domain: "structure",
      nativeClass: "sd-figure",
      profile: "topology",
      direction: "down",
      title: model.title,
      heading: code("结构交互图 · " + model.title),
      nodes: model.nodes.map((node, at) => ({
        id: node.id,
        label: node.label,
        details: [],
        hot: false,
        groupId: containers.get(node.id) ?? containers.get(node.parent),
        nativeClass: "sd-" + node.type,
        structure: { kind: node.type, ordinal: at },
        attributes: { ...node.annotations, ...node.attributes },
      })),
      groups: [...containers].map(([object, id]) => ({
        id,
        label: empty,
        nativeClass: "sd-enclosure",
        attributes: { sources: [] },
        structure: { parent: containers.get(byId.get(object).parent), ordinal: ordinal.get(object) },
      })),
      edges: model.edges.map((edge) => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        arrow: edge.arrow,
        label: edge.label,
        kind:
          edge.arrow === "=>"
            ? "emphasis"
            : edge.arrow === "-->"
              ? "weak"
              : edge.arrow === "<->"
                ? "bidirectional"
                : "normal",
        hot: false,
        relationText: empty,
        attributes: { ...edge.annotations, ...edge.attributes },
      })),
    },
    out,
    allocate,
    {
      nodeKey: false,
      nodeBody: (node, detail) => [
        node.structure.kind === "port"
          ? out.element("span", {
              class: "sd-interface-marker",
              "aria-hidden": "true",
              "data-search-ignore": true,
            })
          : null,
        node.attributes.shape ? figureShapeOutput(node.attributes.shape, out) : null,
        out.element("div", { class: "dg-node-heading" }, [
          node.structure.kind === "object" ? dslGlyphOutput("object", "sd-object-glyph", out) : null,
          out.element("div", { class: "dg-node-titles" }, [
            out.element("div", { class: "dg-node-label" }, [annotatedTextOutput(node.label, {}, out)]),
          ]),
          detail.body,
        ]),
      ],
      legend: [
        [out.text("对象包含"), "嵌套边框表示对象的包含层级，边框内可查看成员和接口。"],
        [out.text("接口"), "方形标记是通信端点，沿箭头查看接口之间的方向。"],
        [out.text("阅读与导航"), "可分别聚焦对象、成员或接口。详情按钮显示对应的说明与来源。"],
      ],
    },
  );
  return model.prose?.length
    ? out.element("section", { class: "structure-document" }, [
        figure,
        out.element("section", { class: "sd-tail xt" }, [
          renderTailProse(model.prose, (value) => proseOutput(value, out), out),
        ]),
      ])
    : figure;
}
