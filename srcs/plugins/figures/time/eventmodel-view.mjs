import { diagramViewOutput } from "../relations/diagram.mjs";
import { compileAnnotatedText } from "../../dsl/syntax/dsl-inline.mjs";

const roles = ["trigger", "command", "event", "view"],
  names = ["触发者 / 界面", "处理命令", "已发生的事件", "查询结果 / 状态"],
  colors = ["source", "operation", "overview", "success"],
  code = (source) => compileAnnotatedText(source, { role: "code" });

/** The semantic Eventmodel IR remains authoritative. Its native members carry
 * stage/role records; no full JSON spec or precomputed SVG scene is delivered. */
export function eventmodelViewOutput(model, out, allocate) {
  const stages = [...new Set(model.nodes.map((node) => node.stage))].sort((a, b) => a - b),
    bandSize = stages.length > 6 ? 3 : Math.max(1, stages.length),
    empty = code(""),
    groups = [
      ...stages.map((stage) => ({
        id: "@event-stage:" + stage,
        label: code("阶段 " + stage),
        attributes: { sources: [] },
        nodeIds: [],
        eventCaption: "stage",
      })),
      ...stages
        .filter((_, ordinal) => ordinal % bandSize === 0)
        .flatMap((_, band) =>
          roles.flatMap((role, at) =>
            model.nodes.some((node) => node.type === role)
              ? [
                  {
                    id: "@event-role:" + (band ? band + ":" : "") + role,
                    label: code(names[at]),
                    attributes: { sources: [], color: colors[at] },
                    nodeIds: [],
                    eventCaption: "role",
                  },
                ]
              : [],
          ),
        ),
    ];
  const projection = {
    id: allocate("figure", "figure"),
    domain: "eventmodel",
    profile: "topology",
    direction: "right",
    title: model.title,
    heading: code("事件模型 · " + model.title),
    nodes: model.nodes.map((node) => ({
      id: node.id,
      label: node.label,
      nativeClass: "em-" + node.type,
      details: [],
      hot: false,
      event: { role: node.type, stage: node.stage },
      attributes: {
        ...node.annotations,
        ...node.attributes,
        color: node.attributes.color || colors[roles.indexOf(node.type)],
      },
    })),
    groups,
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
  };
  return diagramViewOutput(projection, out, allocate, {
    groupLabel: (group) =>
      group.eventCaption === "stage"
        ? [
            out.element("span", { class: "em-stage-kind" }, [out.text("阶段")]),
            out.element("b", { class: "em-stage-number" }, [
              out.text(group.id.slice("@event-stage:".length)),
            ]),
          ]
        : undefined,
    nodeKey: false,
    nodeTabindex: 0,
    nodeDetailSurface: () => true,
    rootAttributes: { "data-event-stage-count": stages.length },
    legend: [
      [out.text("角色行"), "横行按职责区分触发者、命令、事件和查询结果。"],
      [out.text("阶段列"), "从左到右阅读阶段。同一格中的节点由上到下排列。"],
      [out.text("关系与详情"), "沿箭头跟踪关系。节点详情可查看备注和来源。"],
    ],
  });
}
