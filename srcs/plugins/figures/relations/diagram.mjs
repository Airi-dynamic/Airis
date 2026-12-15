import { dslGlyphOutput } from "../../dsl/presentation/dsl-glyphs.mjs";
import { figureShapeOutput, figureInk } from "../../dsl/presentation/figure-shapes.mjs";
import { readerCopy } from "../../../src/shared/reader/reader-copy.mjs";
import { figureGuideOutput } from "../../dsl/presentation/dsl-figure-guide.mjs";
import { detailOutput } from "../../dsl/syntax/dsl-annotations.mjs";
import { dslArrowOutput } from "../../dsl/presentation/dsl-icons.mjs";
import { dslMarkerOutput } from "../../dsl/presentation/dsl-svg.mjs";
import { annotatedTextOutput } from "../../dsl/syntax/dsl-inline.mjs";
import { createDocumentWebIdentities } from "../../dsl/syntax/dsl-sequences.mjs";
import { prepareDiagramIR } from "./diagram-ir.mjs";
import { htmlOutput, hastOutput } from "../../domain/web-output.mjs";
import {
  diagramRootAttributes,
  diagramNodeAttributes,
  diagramGroupAttributes,
  diagramEdgeAttributes,
} from "../../../src/shared/figures/diagram-records.mjs";
import { createLocalWebIdentities } from "../../../compiler/kernel/web-identity.ts";
export { DiagramSyntaxError, parseDiagram, validateDiagramModel } from "./diagram-model.mjs";

function diagramLegend(profile, out) {
  const el = out.element,
    span = (cls, value) => el("span", { class: cls }, [out.text(value)]);
  return [
    [
      span("dg-legend-node", profile === "statechart" ? "状态" : "组件"),
      profile === "statechart"
        ? "节点标出状态，箭头指向可进入的下一状态。"
        : "卡片标出组件，可附带端口和职责。",
    ],
    profile === "statechart"
      ? [el("span", { class: "dg-legend-pseudos" }, [el("i"), el("i")]), "实心圆标出入口，空心圆标出终点。"]
      : [span("dg-legend-group", "组件分组"), "边框内是属于同一组的组件。"],
    [dslArrowOutput("normal", "lg-arrow", out), "沿箭头读直接转换或组件关系。"],
    [dslArrowOutput("rpc", "lg-arrow lg-rpc", out), "强调的关系或 RPC 调用。"],
    [dslArrowOutput("async", "lg-arrow lg-async", out), "异步消息或弱依赖。"],
    [dslArrowOutput("bidirectional", "lg-arrow dg-legend-bidirectional", out), "两个方向都有直接关系。"],
    [
      span("lg-hotrow", "重点"),
      profile === "statechart" ? "粉色标记指出关键状态或转换。" : "粉色标记指出关键组件或连线。",
    ],
    profile === "statechart"
      ? [span("dg-legend-guard", "条件 / 动作"), "条件决定是否发生转换，动作随转换执行。"]
      : [span("dg-legend-port", ":6600"), "组件对外使用的端口。"],
    [span("dg-legend-detail", "源码与说明"), readerCopy.detailHelp],
  ];
}
function diagramOutput(value, out, allocate) {
  return diagramViewOutput(prepareDiagramIR(value), out, allocate);
}

/** Shared native figure chrome; each domain retains its own semantic model
 * and layout producer. This projection is not a second authored Diagram IR. */
export function diagramViewOutput(
  model,
  out,
  allocate,
  {
    legend,
    nodeKey = true,
    nodeBody,
    nodeDetailSurface,
    groupLabel,
    groupDetailInline,
    memberBrowser,
    nodeTabindex,
    toolbarItems,
    rootAttributes,
    beforeToolbar,
  } = {},
) {
  const el = out.element;
  const inline = (text) => annotatedTextOutput(text, {}, out);
  const div = (cls, children, props = {}) => el("div", { class: cls, ...props }, children);
  const span = (cls, children) => el("span", { class: cls }, children);
  const normal = allocate("diagram", "dg-static-arrow-normal");
  const emphasis = allocate.peer(normal, "dg-static-arrow-emphasis");
  const attrs = (detail) => ({ tabindex: "0", ...detail.attributes });
  const nodes = model.nodes.map((node) => {
    if (node.pseudo)
      return div("dg-node dg-pseudo dg-pseudo-" + node.kind, [], {
        ...diagramNodeAttributes(node),
        "aria-label": node.kind === "start" ? "入口" : "终点",
      });
    const surface = nodeDetailSurface?.(node);
    const detail = detailOutput(node.attributes, "diagram-node", out, allocate, { trigger: !surface });
    return div(
      "dg-node dg-" +
        model.profile +
        "-node" +
        (node.nativeClass ? " " + node.nativeClass : "") +
        (node.hot ? " is-hot" : ""),
      nodeBody?.(node, detail, out) ?? [
        node.attributes.shape ? figureShapeOutput(node.attributes.shape, out) : null,
        div("dg-node-heading", [
          node.event
            ? dslGlyphOutput(
                { trigger: "external", command: "command", event: "event", view: "view" }[node.event.role],
                "dg-role-glyph",
                out,
              )
            : null,
          div("dg-node-titles", [
            nodeKey
              ? div("dg-node-head", [
                  el("code", {}, [out.text(node.id)]),
                  node.attributes.port ? span("dg-port", [out.text(":" + node.attributes.port)]) : null,
                ])
              : null,
            div("dg-node-label", [inline(node.label)]),
          ]),
          detail.body,
        ]),
        model.profile === "topology" && node.details.length
          ? el(
              "ul",
              { class: "dg-node-details" },
              node.details.map((value) => el("li", {}, [inline(value)])),
            )
          : null,
      ],
      {
        ...diagramNodeAttributes(node),
        ...(node.attributes.color ? { style: "--dg-node-ink:" + figureInk(node.attributes.color) } : {}),
        ...attrs(detail),
        ...(surface && detail.attributes["data-dsl-detail-owner"]
          ? {
              role: "button",
              "data-dsl-detail-trigger": true,
              "aria-expanded": "false",
              "aria-label": node.label.source,
            }
          : {}),
        ...(nodeTabindex === undefined ? {} : { tabindex: nodeTabindex }),
        ...(node.focusable === false ? { tabindex: null } : {}),
      },
    );
  });
  const groups = model.groups.map((group) => {
    const detail = detailOutput(group.attributes || { sources: [] }, "diagram-group", out, allocate);
    return div(
      "dg-group" +
        (group.eventCaption ? " dg-eventmodel-" + group.eventCaption : "") +
        (group.nativeClass ? " " + group.nativeClass : ""),
      [
        el("span", { class: group.labelClass ?? null }, [
          ...(groupLabel?.(group, out) ?? [inline(group.label)]),
          groupDetailInline?.(group) ? detail.body : null,
        ]),
        groupDetailInline?.(group) ? null : detail.body,
      ],
      {
        ...diagramGroupAttributes(group),
        ...(group.searchIgnore ? { "data-search-ignore": true } : {}),
        ...(group.attributes?.color ? { style: "--dg-node-ink:" + figureInk(group.attributes.color) } : {}),
        ...attrs(detail),
        ...(group.focusable === false ? { tabindex: null } : {}),
      },
    );
  });
  const labels = model.edges.map((edge) => {
    const a = edge.attributes;
    if (!edge.label.source && !a.guard?.source && !a.effect?.source && !a.sources?.length && !a.note?.source)
      return null;
    const detail = detailOutput(a, "diagram-edge", out, allocate);
    return div(
      "dg-edge-label dsl-relation-label" + (edge.hot ? " is-hot" : ""),
      [
        span("dg-edge-text", [
          edge.label.source ? el("span", {}, [inline(edge.label)]) : null,
          a.guard?.source ? span("dg-edge-guard", [out.text("["), inline(a.guard), out.text("]")]) : null,
          a.effect?.source ? span("dg-edge-effect", [out.text("/ "), inline(a.effect)]) : null,
        ]),
        detail.body,
      ],
      { "data-dg-edge-label": edge.id, title: edge.source + " → " + edge.target, ...attrs(detail) },
    );
  });
  const header = figureGuideOutput(model.heading, legend ?? diagramLegend(model.profile, out), out, {
    captionClass: "dg-caption",
    headClass: "cb-head dg-head",
  });
  const zoomButton = (zoom, label, aria, mode = false) =>
    el(
      "button",
      {
        type: "button",
        class: "tb-btn",
        "data-dg-zoom": zoom,
        "aria-label": aria || label,
        ...(mode ? { "aria-pressed": String(zoom === "readable") } : {}),
      },
      [out.text(label)],
    );
  const domainToolbar = div(
    "dg-toolbar dg-domain-toolbar",
    [
      ...(toolbarItems ?? []),
      memberBrowser
        ? el("button", { type: "button", class: "tb-btn", "data-dg-member-browser": true }, [
            out.text(memberBrowser),
          ])
        : null,
    ],
    { role: "toolbar", "aria-label": "图形内容操作", hidden: !toolbarItems?.length && !memberBrowser },
  );
  const toolbar = div("dg-toolbar dg-display-toolbar", [
    el("button", { type: "button", class: "dg-skip", "data-search-ignore": true }, [out.text("跳过图形")]),
    div(
      "dg-zoom-controls",
      [
        zoomButton("out", "−", "缩小"),
        zoomButton("in", "＋", "放大"),
        el("output", { "data-dg-scale": true, "aria-label": "当前缩放比例" }, [out.text("100%")]),
      ],
      { role: "group", "aria-label": "缩放" },
    ),
    div(
      "dg-mode-controls",
      [
        zoomButton("readable", "可读", "可读", true),
        zoomButton("fit", "全图", "全图", true),
        zoomButton("actual", "100%", "100%", true),
      ],
      { role: "group", "aria-label": "视图" },
    ),
  ]);
  const relations = el(
    "ul",
    { class: "dg-relations", "aria-label": "图中关系", "data-search-ignore": true },
    model.edges.map((edge) =>
      el("li", diagramEdgeAttributes(edge), [
        el("code", {}, [out.text(edge.source)]),
        out.text(" " + edge.arrow + " "),
        edge.targetText ? inline(edge.targetText) : el("code", {}, [out.text(edge.target)]),
        edge.label.source ? out.join([out.text("："), inline(edge.label)]) : null,
        edge.relationText.source
          ? out.join([out.text("（"), inline(edge.relationText), out.text("）")])
          : null,
      ]),
    ),
  );
  return el(
    "figure",
    {
      class:
        "custom-block diagram dg dg-" +
        model.profile +
        (model.domain ? " dg-" + model.domain : "") +
        (model.nativeClass ? " " + model.nativeClass : ""),
      ...(model.id ? { id: model.id } : {}),
      "data-diagram": true,
      "data-diagram-domain": model.domain || model.profile,
      ...diagramRootAttributes(model),
      ...rootAttributes,
    },
    [
      header,
      beforeToolbar,
      toolbar,
      domainToolbar,
      div("dg-status", [out.text("正在计算布局…")], {
        "data-search-ignore": true,
        role: "status",
        "aria-live": "polite",
      }),
      div("dg-viewport", [
        div("dg-sizer", [
          div("dg-stage", [
            el("svg", { class: "dg-svg", "aria-hidden": "true" }, [
              el("defs", {}, [dslMarkerOutput(normal, {}, out), dslMarkerOutput(emphasis, {}, out)]),
              el("g", { class: "dg-edge-layer" }),
            ]),
            div("dg-groups", groups),
            div("dg-nodes", nodes),
            div("dg-labels", labels),
          ]),
        ]),
      ]),
      relations,
    ],
  );
}

export function renderDiagramModel(model) {
  return diagramOutput(model, htmlOutput, createDocumentWebIdentities());
}
export function lowerDiagramWeb(model) {
  return diagramOutput(model, hastOutput, createLocalWebIdentities());
}
