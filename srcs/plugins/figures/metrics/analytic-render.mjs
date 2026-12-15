import { renderTailProse } from "../../markdown/tail-prose.mjs";
import { figureSvgOutput } from "../../../src/shared/figures/figure-scene.mjs";
import { analyticKinds, validateAnalyticIR } from "./analytic-domain.mjs";
import { layoutAnalytic, layoutConnectedChain } from "./analytic-layout.mjs";
import { htmlOutput, hastOutput, jsonDataOutput } from "../../domain/web-output.mjs";
import { annotatedTextOutput } from "../../dsl/syntax/dsl-inline.mjs";
import { detailOutput } from "../../dsl/syntax/dsl-annotations.mjs";
import { blockHeaderOutput } from "../../dsl/presentation/dsl-rendering.mjs";
import { createDocumentWebIdentities } from "../../dsl/syntax/dsl-sequences.mjs";
import { createLocalWebIdentities } from "../../../compiler/kernel/web-identity.ts";
import { textWidth } from "../../../src/shared/text-width.mjs";
import { ganttViewOutput } from "../time/gantt-view.mjs";
import { eventmodelViewOutput } from "../time/eventmodel-view.mjs";
import { fishboneViewOutput } from "../relations/fishbone-view.mjs";
import { quadrantViewOutput } from "./quadrant-view.mjs";
import { structureViewOutput } from "../structure/structure-view.mjs";
import { timingViewOutput } from "../time/timing-view.mjs";
// Geometry follows the reader font, including its shared DSL typography override.
const coordinate = (v) => `${v}px`;
const geometry = (b) =>
  `left:${coordinate(b.x)};top:${coordinate(b.y)};width:${coordinate(b.width)};height:${coordinate(b.height)}`;
const source = (v) => (typeof v === "string" ? v : v?.source || "");

/** One output algebra emits both legacy HTML and native reusable web units. */
export function figureSceneOutput(model, scene, out, allocate) {
  const el = out.element,
    txt = out.text,
    div = (cls, children, attrs = {}) => el("div", { class: cls, ...attrs }, children),
    identity = allocate("figure", "figure");
  const detail = (item) =>
    detailOutput(
      item.type === "point"
        ? {
            ...item.annotations,
            note: item.annotations.note || "作者声明坐标：x = " + item.x + "，y = " + item.y,
          }
        : item.type === "interval"
          ? {
              ...item.annotations,
              note:
                item.annotations.note ||
                source(item.label) + "；区间 " + item.start + ".." + item.end + " " + model.config.unit,
            }
          : item.annotations || { sources: [] },
      "figure",
      out,
      (ns, prefix) => allocate(ns, "-" + prefix, identity),
    );
  const content = (value) => annotatedTextOutput(value, {}, out);
  const pathAttrs = (item) => ({ "data-figure-path": item.pathId || null });
  const svg = figureSvgOutput(scene, out);
  const ordinals = new Map((model.nodes || []).map((node, ordinal) => [node.id, ordinal + 1]));
  const boxes = scene.boxes.map((b) => {
    const d = detail(b.item),
      shape = b.shape === "circle" || b.shape === "diamond" ? b.shape : "",
      hiddenLabel =
        b.mark === "interval" &&
        (b.width < 85 ||
          Math.ceil((textWidth(source(b.item.label)) * 7) / Math.max(1, b.width - 16)) * 20 + 8 > b.height);
    return div(
      "af-node af-" +
        (b.mark || "node") +
        (b.portAnchorOffset ? " af-port-trailing" : "") +
        (shape ? " af-shape-" + shape : "") +
        (hiddenLabel ? " af-narrow" : "") +
        (b.external ? " af-external-point" : ""),
      [
        b.mark === "point"
          ? el("small", { class: "af-point-index", "data-search-ignore": true }, [
              txt(String(ordinals.get(b.item.id) ?? 0)),
            ])
          : null,
        el("span", { class: "af-label" }, [
          b.timeLabel ? el("span", { class: "af-constraint-time" }, [out.text(b.timeLabel + " · ")]) : null,
          content(b.item.label),
        ]),
        d.body,
      ],
      {
        style:
          geometry(b) +
          (b.headerHeight ? ";--af-header-height:" + coordinate(b.headerHeight) : "") +
          (shape ? ";--af-shape-inset:" + coordinate(b.width * (shape === "circle" ? 0.18 : 0.25)) : ""),
        "data-figure-node": b.item.id,
        "data-figure-obstacle": true,
        "data-figure-node-type": b.item.type,
        tabindex: 0,
        "data-figure-shape": b.shape || null,
        ...pathAttrs(b.item),
        ...d.attributes,
        "aria-label": (b.timeLabel ? b.timeLabel + " · " : "") + source(b.item.label),
      },
    );
  });
  const edgeLabels = scene.lines
    .filter((l) => l.labelBox)
    .map((line) => {
      const d = detail(line.item);
      return div("af-edge-label dsl-relation-label", [el("span", {}, [content(line.item.label)]), d.body], {
        style: geometry(line.labelBox),
        "data-figure-edge-label": line.item.id,
        "data-figure-obstacle": true,
        tabindex: 0,
        ...d.attributes,
        ...pathAttrs(line.item),
      });
    });
  const names = new Map([
    ...(model.nodes || []).map((n) => [n.id, source(n.label)]),
    ...scene.boxes.map((b) => [b.item.id, source(b.item.label)]),
  ]);
  const relations = scene.lines.filter(
    (l) => l.item?.source || l.item?.annotations?.note || l.item?.annotations?.sources?.length,
  );
  const relationships = el("ol", { class: "af-relations", "data-search-ignore": true }, [
    ...scene.boxes.map((b) =>
      el("li", {}, [txt((b.item.parent ? names.get(b.item.parent) + " / " : "") + source(b.item.label))]),
    ),
    ...relations.map((l) =>
      el("li", {}, [
        txt(
          [
            names.get(l.item.source) || l.item.source,
            l.item.arrow,
            names.get(l.item.target) || l.item.target,
            source(l.item.label),
          ]
            .filter(Boolean)
            .join(" "),
        ),
      ]),
    ),
  ]);
  const pickerItems = model.dialect === "intervals" ? model.nodes.filter((n) => n.type === "interval") : [];
  const pathButtons =
    model.dialect === "flow"
      ? [[null, "全部路径"], ...model.paths.map((p) => [p.id, source(p.label) || p.id])]
      : [];
  const pointPicker = pickerItems.length
    ? div(
        "af-point-picker",
        [
          el("label", {}, [
            txt(model.dialect === "intervals" ? "查看区间 " : "查看策略 "),
            el(
              "select",
              { "data-figure-point-select": true },
              pickerItems.map((n) =>
                el("option", { value: n.id }, [
                  txt(
                    (model.dialect === "intervals"
                      ? names.get(n.parent) + " · " + n.start + ".." + n.end + " · "
                      : "") + source(n.label),
                  ),
                ]),
              ),
            ),
          ]),
          ...pickerItems.map((n, i) => {
            const d = detail(n);
            return div("af-point-selection", [content(n.label), d.body], {
              "data-figure-point-owner": n.id,
              hidden: i > 0,
              ...d.attributes,
            });
          }),
        ],
        { hidden: !scene.narrowIntervals?.length },
      )
    : null;
  return el(
    "figure",
    {
      class: "custom-block xt analytic-figure af-" + model.dialect,
      id: identity,
      "data-figure": true,
      "data-figure-width": scene.width,
      "aria-label": model.title,
    },
    [
      blockHeaderOutput(
        (analyticKinds[model.dialect] || "线性流程图") + " · " + model.title,
        [
          [txt("图元 / 关系"), "节点表示对象、状态或任务。点击详情按钮查看说明和源码位置。"],
          [txt("→ / ⇢"), "箭头指向关系的接收方。实线表示直接关系，虚线表示异步交接。"],
        ],
        out,
      ),
      div("af-toolbar", [
        div(
          "af-zoom-controls",
          [
            ...[
              ["out", "−"],
              ["in", "＋"],
            ].map(([action, title]) =>
              el(
                "button",
                {
                  type: "button",
                  class: "tb-btn",
                  "data-figure-action": action,
                  "aria-label": action === "out" ? "缩小" : "放大",
                },
                [txt(title)],
              ),
            ),
            el("output", { "data-figure-scale": true, "aria-label": "当前缩放比例" }, [txt("100%")]),
          ],
          { role: "group", "aria-label": "缩放" },
        ),
        div(
          "af-mode-controls",
          [
            ...[
              ["readable", "可读"],
              ["fit", "全图"],
              ["actual", "100%"],
            ].map(([action, title]) =>
              el(
                "button",
                {
                  type: "button",
                  class: "tb-btn",
                  "data-figure-action": action,
                  "aria-label": title,
                  "aria-pressed": String(action === "readable"),
                },
                [txt(title)],
              ),
            ),
          ],
          { role: "group", "aria-label": "视图" },
        ),
      ]),
      div(pathButtons.length ? "af-workbench af-has-paths" : "af-workbench", [
        pathButtons.length
          ? div(
              "af-path-controls",
              pathButtons.map(([id, title]) =>
                el(
                  "button",
                  {
                    type: "button",
                    class: "tb-btn",
                    "data-figure-focus": id || "",
                    "aria-pressed": id ? "false" : "true",
                  },
                  [txt(title)],
                ),
              ),
              { role: "group", "aria-label": "阅读路径" },
            )
          : null,
        pointPicker,
        div(
          "af-scroll xt-scroll",
          [
            div("af-stage", [svg, ...boxes, ...edgeLabels], {
              style: `width:${scene.width}px;height:${scene.height}px`,
            }),
          ],
          { tabindex: 0, role: "region", "aria-label": "图体，可滚动，鼠标拖动空白处平移" },
        ),
      ]),
      jsonDataOutput(model, { class: "af-spec" }, out),
      relationships,
      renderTailProse(model.prose || [], (value) => annotatedTextOutput(value, { role: "prose" }, out), out),
    ],
  );
}
export function renderAnalyticModel(model) {
  validateAnalyticIR(model);
  if (model.dialect === "intervals")
    return timingViewOutput(model, htmlOutput, createDocumentWebIdentities());
  if (model.dialect === "structure")
    return structureViewOutput(model, htmlOutput, createDocumentWebIdentities());
  if (model.dialect === "quadrant")
    return quadrantViewOutput(model, htmlOutput, createDocumentWebIdentities());
  if (model.dialect === "eventmodel")
    return eventmodelViewOutput(model, htmlOutput, createDocumentWebIdentities());
  if (model.dialect === "fishbone")
    return fishboneViewOutput(model, htmlOutput, createDocumentWebIdentities());
  return model.dialect === "gantt"
    ? ganttViewOutput(model, htmlOutput, createDocumentWebIdentities())
    : figureSceneOutput(model, layoutAnalytic(model), htmlOutput, createDocumentWebIdentities());
}
export function lowerAnalyticWeb(model) {
  validateAnalyticIR(model);
  if (model.dialect === "intervals") return timingViewOutput(model, hastOutput, createLocalWebIdentities());
  if (model.dialect === "structure")
    return structureViewOutput(model, hastOutput, createLocalWebIdentities());
  if (model.dialect === "quadrant") return quadrantViewOutput(model, hastOutput, createLocalWebIdentities());
  if (model.dialect === "eventmodel")
    return eventmodelViewOutput(model, hastOutput, createLocalWebIdentities());
  if (model.dialect === "fishbone") return fishboneViewOutput(model, hastOutput, createLocalWebIdentities());
  return model.dialect === "gantt"
    ? ganttViewOutput(model, hastOutput, createLocalWebIdentities())
    : figureSceneOutput(model, layoutAnalytic(model), hastOutput, createLocalWebIdentities());
}
export function connectedChainOutput(model, out, allocate) {
  return figureSceneOutput(model, layoutConnectedChain(model), out, allocate);
}
