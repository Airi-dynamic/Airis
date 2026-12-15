import { connectedChainOutput } from "../metrics/analytic-render.mjs";
import { readerCopy } from "../../../src/shared/reader/reader-copy.mjs";
import { figureGuideOutput } from "../../dsl/presentation/dsl-figure-guide.mjs";
import { dslDetailIconOutput } from "../../../src/shared/dsl/dsl-detail-control.mjs";
import { detailOutput } from "../../dsl/syntax/dsl-annotations.mjs";
import { renderTailProse } from "../../markdown/tail-prose.mjs";
import { createDocumentWebIdentities } from "../../dsl/syntax/dsl-sequences.mjs";
import { dslArrowOutput } from "../../dsl/presentation/dsl-icons.mjs";
import { dslMarkerOutput } from "../../dsl/presentation/dsl-svg.mjs";
import { annotatedTextOutput } from "../../dsl/syntax/dsl-inline.mjs";
import { prepareChainIR, chainClientPayload } from "./chain-ir.mjs";
import { htmlOutput, hastOutput, jsonDataOutput } from "../../domain/web-output.mjs";
import { createLocalWebIdentities } from "../../../compiler/kernel/web-identity.ts";
export { ChainSyntaxError, parseChain, validateChainModel } from "./chain-model.mjs";

function chainLegend(out) {
  const span = (cls, text) => out.element("span", { class: cls }, [out.text(text)]);
  return [
    [span("ch-step", "步骤"), "沿箭头读取执行步骤。粉色标记指出关键步骤。"],
    [dslArrowOutput("normal", "lg-arrow", out), "按箭头进入下一步。"],
    [dslArrowOutput("rpc", "lg-arrow lg-rpc", out), "重点交接或 RPC 调用。"],
    [dslArrowOutput("async", "lg-arrow lg-async", out), "工作异步移交给下一步。"],
    [span("ch-span-demo", "└──┘"), "括号覆盖同一阶段内的连续步骤。"],
    [span("ch-span-demo", "──┘"), "括号开口处在相邻行续接同一阶段。"],
    [
      out.element("span", { class: "dsl-detail-demo", "aria-hidden": "true" }, [dslDetailIconOutput(out)]),
      readerCopy.detailHelp,
    ],
  ];
}
function chainOutput(value, out, allocate) {
  const model = prepareChainIR(value);
  if (model.connections?.length) return connectedChainOutput(model, out, allocate);
  const el = out.element,
    figure = allocate("chain", "chain");
  const inline = (value) => annotatedTextOutput(value, {}, out);
  const div = (cls, children, props = {}) => el("div", { class: cls, ...props }, children);
  const detail = (annotations, kind) =>
    detailOutput(annotations, "-" + kind, out, (namespace, prefix) => allocate(namespace, prefix, figure));
  const attrs = (value) => (Object.keys(value.attributes).length ? value.attributes : { tabindex: "0" });
  const header = figureGuideOutput(model.heading, chainLegend(out), out, { captionClass: "ch-caption" });
  const paths = model.paths.map((path, index) => {
    const pathDetail = detail(path.annotations, "path");
    const title =
      path.label.source || Object.keys(pathDetail.attributes).length
        ? div(
            "ch-path-title",
            [path.label.source ? inline(path.label) : null, pathDetail.body],
            attrs(pathDetail),
          )
        : null;
    const steps = path.steps.map((step) => {
      const d = detail(step.annotations, "step");
      return div("ch-step" + (step.hot ? " is-hot" : ""), [el("span", {}, [inline(step.label)]), d.body], {
        "data-ch-step": step.id,
        ...attrs(d),
      });
    });
    const links = path.links.map((link) => {
      const d = detail(link.annotations, "link");
      if (!link.label.source && !Object.keys(d.attributes).length) return null;
      return div(
        "ch-link-label ch-link-" + link.kind + (link.hot ? " is-hot" : ""),
        [link.label.source ? el("span", {}, [inline(link.label)]) : null, d.body],
        { "data-ch-link-label": link.id, ...attrs(d) },
      );
    });
    const spans = path.spans.map((s) => {
      const d = detail(s.annotations, "span");
      return div("ch-span-label" + (s.hot ? " is-hot" : ""), [el("span", {}, [inline(s.label)]), d.body], {
        "data-ch-span-label": s.id,
        ...attrs(d),
      });
    });
    const fallback = el(
      "ol",
      { class: "ch-fallback", "data-search-ignore": true },
      path.steps.map((step, i) =>
        el("li", {}, [
          inline(step.label),
          path.links[i]?.label.source
            ? out.join([out.text(" "), el("span", {}, [out.text("→ "), inline(path.links[i].label)])])
            : null,
        ]),
      ),
    );
    const relations = el(
      "ol",
      { class: "ch-relations", "data-search-ignore": true },
      path.links.map((link) =>
        el("li", {}, [
          el("code", {}, [out.text(link.source)]),
          out.text(" " + link.arrow + " "),
          el("code", {}, [out.text(link.target)]),
          link.label.source ? out.join([out.text("："), inline(link.label)]) : null,
        ]),
      ),
    );
    const marker = allocate.derive(figure, "-arrow-" + (index + 1));
    return el("section", { class: "ch-path", "data-ch-path": path.id }, [
      title,
      div("ch-viewport", [
        div(
          "ch-canvas",
          [
            el("svg", { class: "ch-svg", "aria-hidden": "true" }, [
              el("defs", {}, [dslMarkerOutput(marker, {}, out)]),
              el("g", { class: "ch-span-layer" }),
              el("g", { class: "ch-link-layer" }),
            ]),
            div("ch-node-layer", steps),
            div("ch-label-layer", [...links, ...spans]),
          ],
          { "data-ch-canvas": true },
        ),
        fallback,
      ]),
      relations,
    ]);
  });
  return el(
    "figure",
    { class: "custom-block xt chain", id: figure, "data-chain": true, "data-ch-ready": "false" },
    [
      header,
      div("ch-body", paths),
      renderTailProse(model.prose, (text) => annotatedTextOutput(text, { role: "prose" }, out), out),
      jsonDataOutput(chainClientPayload(model), { class: "ch-spec", "data-search-ignore": true }, out),
    ],
  );
}

export function renderChainModel(model) {
  return chainOutput(model, htmlOutput, createDocumentWebIdentities());
}
export function lowerChainWeb(model) {
  return chainOutput(model, hastOutput, createLocalWebIdentities());
}
