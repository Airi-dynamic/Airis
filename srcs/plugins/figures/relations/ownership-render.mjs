import { dslGlyphOutput } from "../../dsl/presentation/dsl-glyphs.mjs";
import { OWN_KINDS } from "./ownership.mjs";
export { parseOwnership, validateOwnershipModel } from "./ownership.mjs";
import { prepareOwnershipIR } from "./ownership-ir.mjs";
import { detailOutput, sourceToggleOutput } from "../../dsl/syntax/dsl-annotations.mjs";
import { dslArrowOutput } from "../../dsl/presentation/dsl-icons.mjs";
import { renderDslInline, renderDslComment } from "../../dsl/syntax/dsl-inline.mjs";
import {
  renderProse,
  proseOutput,
  blockHeaderOutput,
  mapTree,
  branchOutput,
} from "../../dsl/presentation/dsl-rendering.mjs";
import { renderTailProse } from "../../markdown/tail-prose.mjs";
import { htmlOutput, hastOutput, jsonDataOutput } from "../../domain/web-output.mjs";
import { createDocumentWebIdentities } from "../../dsl/syntax/dsl-sequences.mjs";
import { createLocalWebIdentities } from "../../../compiler/kernel/web-identity.ts";

function ownershipLegend(out) {
  const span = (cls, text) => out.element("span", { class: cls }, [out.text(text)]);
  return [
    ...Object.entries(OWN_KINDS)
      .filter(([, [label]]) => label)
      .map(([kind, [label, tip]]) => [span("own-badge own-" + kind, label), tip]),
    [span("xt-type", "MetaMgr"), "节点所指对象的类型。"],
    [span("xt-prose", "分组说明"), "说明下方一组节点的背景。持有方式由节点上的标签给出。"],
    [
      out.join([span("xt-file", "file.cpp"), span("xt-loc", "L120")]),
      "用标题栏的眼形按钮切换节点的文件与行号。关系线的详情按钮显示该关系的源码位置和备注。",
    ],
    [span("lg-hotrow", "重点行"), "粉色标记指出关键对象或持有关系。"],
    [span("lg-tri", "▾"), "点击三角展开或收起下级关系。"],
    [span("lg-row-demo", "一棵树"), "每棵树从自己的根对象展开，跨树关系用连线标出。"],
    [span("xt-code xt-anchor", "关系端点"), "对象上供关系线连接的位置。"],
    [dslArrowOutput("rpc", "lg-arrow lg-rpc", out), "跨树连线可标记同一对象或额外引用。"],
  ];
}
function renderOwnershipEntry(entry, out) {
  const [label, tip] = OWN_KINDS[entry.kind];
  return {
    ...entry,
    ownership: true,
    badge: label
      ? out.element("span", { class: "own-badge own-" + entry.kind, title: tip }, [out.text(label)])
      : null,
  };
}
function renderOwnershipEdge(edge) {
  return {
    f: edge.from,
    t: edge.to,
    k: edge.kind,
    lab: edge.label.source,
    ret: edge.result.source,
    tip: edge.comment.source,
    labHtml: renderDslInline(edge.label),
    retHtml: renderDslInline(edge.result),
    tipHtml: renderDslComment(edge.comment),
    hot: edge.hot,
    sources: edge.sources,
    files: edge.files,
    locs: edge.locs,
  };
}
function ownershipLinkDetail(edge, index, out, allocate) {
  const sources = edge.sources.length ? edge.sources : [...edge.files, ...edge.locs];
  if (!sources.length && !edge.comment.source) return null;
  const detail = detailOutput(
    { sources: sources.map((location) => ({ location })), note: edge.comment },
    "ownership-link-detail",
    out,
    allocate,
  );
  // Compile citations before the relationship label is positioned. The client
  // moves these nodes into its label rather than interpreting source strings.
  return out.element(
    "span",
    { hidden: true, "data-own-link-detail": index, "data-search-ignore": true, ...detail.attributes },
    [detail.body],
  );
}
function ownershipOutput(value, out, allocate) {
  const model = prepareOwnershipIR(value),
    sections = model.trees;
  const links = model.links.map(renderOwnershipEdge),
    el = out.element;
  const head = "所有权 · " + model.title;
  const headTitle = renderProse(model.heading);
  const trees = sections.map((section) => {
    const entries = mapTree(section.entries, (entry) => renderOwnershipEntry(entry, out));
    const repeatsOnlyBlockTitle = sections.length === 1 && renderProse(section.title) === headTitle;
    const title =
      !repeatsOnlyBlockTitle && (section.title.text.source || section.title.tags.length)
        ? el("div", { class: "own-tree-title" }, [proseOutput(section.title, out)])
        : null;
    return el("div", { class: "own-tree" }, [
      title,
      el(
        "ul",
        { class: "xt-root own-layout" },
        entries.map((entry) => branchOutput(entry, 0, out)),
      ),
    ]);
  });
  const treeHasSources = (entries) =>
    entries.some((entry) => entry.item.annotations.sources.length || treeHasSources(entry.children));
  const hasSources = sections.some((section) => treeHasSources(section.entries));
  return el(
    "div",
    { class: "custom-block xt ownership own-forest" + (hasSources ? " has-tree-sources" : "") },
    [
      el("div", { class: "xt-head" }, [
        blockHeaderOutput(head, ownershipLegend(out), out),
        hasSources ? sourceToggleOutput(out) : null,
      ]),
      el("div", { class: "xt-scroll" }, [
        el(
          "div",
          {
            id: allocate("ownership-canvas", "own-canvas"),
            class: "own-canvas" + (links.length ? " has-links" : ""),
          },
          [
            dslGlyphOutput("arrowhead", "own-marker-template", out),
            el("svg", { class: "own-link-svg", "aria-hidden": "true" }),
            el("div", { class: "own-forest-row" }, trees),
            ...model.links.map((edge, index) => ownershipLinkDetail(edge, index, out, allocate)),
            jsonDataOutput(links, { class: "own-link-data", "data-search-ignore": true }, out),
          ],
        ),
      ]),
      renderTailProse(model.proses, (text) => proseOutput(text, out), out),
    ],
  );
}

export function renderOwnershipModel(model) {
  return ownershipOutput(model, htmlOutput, createDocumentWebIdentities());
}
export function lowerOwnershipWeb(model) {
  return ownershipOutput(model, hastOutput, createLocalWebIdentities());
}
