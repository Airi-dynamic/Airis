import { diagramViewOutput } from "./diagram.mjs";
import { compileAnnotatedText } from "../../dsl/syntax/dsl-inline.mjs";

const text = (source) => compileAnnotatedText(source, { role: "prose" });

/** Cause identities and parentage remain the accepted Fishbone IR. Native
 * records carry those facts into the common paged geometry producer. */
export function fishboneViewOutput(model, out, allocate) {
  const effect = "@fish-effect",
    empty = text(""),
    effectLabel = text(model.config.effect),
    effectReference = text("结果");
  let root = 0;
  return diagramViewOutput(
    {
      id: allocate("figure", "figure"),
      domain: "fishbone",
      profile: "topology",
      direction: "right",
      title: model.title,
      heading: text("鱼骨图 · " + model.title),
      nodes: [
        ...model.nodes.map((node) => ({
          id: node.id,
          label: node.label,
          nativeClass: node.parent ? "fb-evidence" : "fb-cause",
          details: [],
          hot: false,
          attributes: { ...node.annotations, ...node.attributes },
          fishbone: {
            role: "cause",
            ...(node.parent ? { parent: node.parent } : { root: root++ }),
            ...(node.attributes.color ? { color: node.attributes.color } : {}),
          },
        })),
        {
          id: effect,
          label: effectLabel,
          nativeClass: "fb-effect",
          details: [],
          hot: false,
          attributes: { sources: [], color: "operation" },
          fishbone: { role: "effect" },
        },
      ],
      groups: [],
      edges: model.nodes.map((node) => ({
        id: "@fish-edge:" + node.id,
        source: node.id,
        target: node.parent || effect,
        ...(!node.parent ? { targetText: effectReference } : {}),
        arrow: "—",
        kind: "normal",
        noArrow: true,
        label: empty,
        relationText: empty,
        attributes: { sources: [] },
      })),
    },
    out,
    allocate,
    {
      nodeKey: false,
      legend: [
        [out.text("主原因"), "在主轴两侧查看直接原因。分支沿主轴汇向同一个结果。"],
        [out.text("子原因"), "细分支接在所属原因上。沿分支可追到更具体的原因。"],
        [out.text("结果与详情"), "主轴箭头指向结果。原因旁的详情按钮显示对应说明和来源。"],
      ],
    },
  );
}
