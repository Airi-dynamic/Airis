import { rpcLinkOutput } from "./dsl-rpc-render.mjs";
import { blockTitleOutput } from "./dsl-display-title.mjs";
import { guidePanelOutput } from "./dsl-figure-guide.mjs";
import { htmlOutput } from "../../../src/shared/wire/web-output.mjs";
import { parseInline } from "../syntax/dsl-syntax.mjs";
export {
  parseInline,
  indentLevel,
  parseIndentTree,
  mapTree,
  extractMarkedType,
} from "../syntax/dsl-syntax.mjs";
import { renderTailProse } from "../../markdown/tail-prose.mjs";
import { sourceToggleOutput, noteInlineOutput, sourcesInlineOutput } from "../syntax/dsl-annotations.mjs";
import { annotationsFromInline } from "../syntax/dsl-annotation-model.mjs";
import { textWidth } from "../../../src/shared/text-width.mjs";
import { normalizeTreeCallable } from "../../../src/shared/dsl/semantic-code.mjs";
import { annotatedTextOutput } from "../syntax/dsl-inline.mjs";

export function proseOutput(p, out = htmlOutput) {
  const it = typeof p === "string" ? parseInline(p) : p;
  const role = typeof p === "string" || it.kind === "prose" ? "prose" : "code";
  const parts = [];
  if (it.hot) parts.push(out.element("span", { class: "xt-hot", "aria-hidden": "true" }, [out.text("★")]));
  if (typeof it.text === "string" ? it.text : it.text?.source)
    parts.push(out.element("span", {}, [annotatedTextOutput(it.text, { role }, out)]));
  if (it.ret)
    parts.push(out.element("span", { class: "xt-ret" }, [annotatedTextOutput(it.ret, { role }, out)]));
  if (it.note) parts.push(out.element("span", { class: "xt-note" }, [annotatedTextOutput(it.note, {}, out)]));
  const tag = (item) => {
    if (item.file) parts.push(out.element("span", { class: "xt-file" }, [out.text(item.file)]));
    if (item.loc) parts.push(out.element("span", { class: "xt-loc" }, [out.text(item.loc)]));
  };
  tag(it);
  for (const item of (it.tags ?? []).slice(1)) tag(item);
  return out.join(parts);
}
export function renderProse(p) {
  return proseOutput(p);
}

export function renderProseGroup(proses) {
  return renderTailProse(proses, renderProse);
}

export function blockHeaderOutput(head, rows, out = htmlOutput) {
  const { title, children } = blockTitleOutput(head, out);
  return out.element("details", { class: "cb-guide" }, [
    out.element("summary", { class: "cb-head" }, [
      out.element("span", { class: "cb-head-title", title }, children),
      out.element("span", { class: "cb-head-action", "aria-hidden": "true", "data-search-ignore": true }, [
        out.element("span", {}, [out.text("符号说明")]),
        out.element("i"),
      ]),
    ]),
    guidePanelOutput(title, rows, out),
  ]);
}
export function blockHeaderHtml(head, rows) {
  return blockHeaderOutput(head, rows);
}

export const KIND_CLS = {
  code: "xt-code",
  prose: "xt-prose",
  cond: "xt-cond",
  band: "xt-band",
  wave: "xt-wave",
  moment: "xt-moment",
  unwind: "xt-code xt-unwind",
};

export function rowOutput(entry, isParent, depth = 0, out = htmlOutput) {
  const it = entry.item;
  const annotations = it.annotations ?? annotationsFromInline(it);
  const el = out.element,
    text = out.text;
  const inline = (value) => annotatedTextOutput(value, {}, out);
  const code = (value) => annotatedTextOutput(value, { role: "code" }, out);
  const note = noteInlineOutput(annotations, out);
  const tabStop = isParent ? {} : { tabindex: "0" };
  const sources = annotations.sources?.length
    ? el("span", { class: "xt-tree-sources", "data-search-boundary": true }, [
        sourcesInlineOutput(annotations, "", out),
      ])
    : null;
  if (entry.commentOnly) {
    return el(
      "span",
      {
        class: "xt-row" + (it.hot ? " is-hot" : ""),
        "data-tree-depth": depth,
        ...tabStop,
      },
      [
        el("span", { class: "xt-tree-primary" }, [
          el("span", { class: "xt-main" }, [
            it.hot
              ? el("span", { class: "xt-hot", "aria-hidden": "true", title: "重点" }, [text("★")])
              : null,
            note,
          ]),
        ]),
        sources,
      ],
    );
  }
  const tgl = el("i", { class: "xt-tgl" + (isParent ? "" : " xt-tgl-none"), "aria-hidden": "true" });
  const codeLike = it.kind === "code" || it.kind === "unwind";
  const primaryText =
    codeLike && entry.callchain
      ? (entry.callable ??
        normalizeTreeCallable(typeof it.text === "string" ? it.text : it.text.source, true))
      : it.text;
  const parts = [
    it.bullet ? el("span", { class: "xt-li", "aria-hidden": "true" }, [text("•")]) : null,
    it.hot ? el("span", { class: "xt-hot", "aria-hidden": "true", title: "重点" }, [text("★")]) : null,
    el(
      "span",
      {
        class: KIND_CLS[it.kind] + (it.anchor ? " xt-anchor" : ""),
        ...(it.anchor ? { "data-own-anchor": it.anchor } : {}),
      },
      [codeLike ? code(primaryText) : inline(primaryText)],
    ),
  ];
  const main = entry.ownership
    ? el("span", { class: "xt-main" }, [
        tgl,
        el("span", { class: "own-kind" }, [entry.badge]),
        el("span", { class: "xt-main own-content" }, parts),
      ])
    : el("span", { class: "xt-main" }, [tgl, entry.badge, ...parts]);
  const typeLabel = it.type
    ? el("span", { class: "xt-type" }, [
        entry.ownership ? el("span", { class: "xt-type-value" }, [code(it.type)]) : code(it.type),
      ])
    : null;
  const hasNote = Boolean(annotations?.note);
  const comment = hasNote ? el("span", { class: "xt-tree-comment" }, [note]) : null;
  const structural = [];
  if (it.rpc) structural.push(rpcLinkOutput(it, out));
  if (it.ret)
    structural.push(el("span", { class: "xt-result" }, [el("span", { class: "xt-ret" }, [inline(it.ret)])]));
  return el(
    "span",
    {
      class:
        "xt-row" +
        (entry.ownership ? " own-row" : "") +
        (it.hot ? " is-hot" : "") +
        (hasNote ? " has-tree-comment" : ""),
      "data-tree-depth": depth,
      ...tabStop,
    },
    [
      el("span", { class: "xt-tree-primary" }, [main, typeLabel]),
      comment,
      structural.length ? el("span", { class: "xt-tree-structural" }, structural) : null,
      sources,
    ],
  );
}

export const textUnits = (value) => textWidth(value);

export function branchOutput(entry, depth = 0, out = htmlOutput) {
  const el = out.element;
  if (entry.annotation && !entry.children.length)
    return el("li", { class: "xt-owned-prose", role: "none" }, [
      el("span", { role: "note" }, [rowOutput(entry, false, depth, out)]),
    ]);
  if (entry.children.length)
    return el("li", { class: "xt-node" }, [
      el("details", { open: true, style: "--xt-depth:" + depth }, [
        el("summary", {}, [rowOutput(entry, true, depth, out)]),
        el(
          "ul",
          { class: "xt-children" },
          entry.children.map((child) => branchOutput(child, depth + 1, out)),
        ),
      ]),
    ]);
  return el("li", { class: "xt-node xt-leaf" }, [rowOutput(entry, false, depth, out)]);
}

export function treeBlockOutput(cls, head, entries, legendRows, out = htmlOutput, tail = null) {
  const hasSourcesIn = (nodes) =>
    nodes.some(
      (entry) =>
        (entry.item.annotations ?? annotationsFromInline(entry.item)).sources.length ||
        hasSourcesIn(entry.children),
    );
  const hasSources = hasSourcesIn(entries),
    el = out.element;
  return el("div", { class: "custom-block xt " + cls + (hasSources ? " has-tree-sources" : "") }, [
    el("div", { class: "xt-head" }, [
      blockHeaderOutput(head, legendRows, out),
      hasSources ? sourceToggleOutput(out) : null,
    ]),
    el("div", { class: "xt-scroll" }, [
      el(
        "ul",
        { class: "xt-root" },
        entries.map((entry) => branchOutput(entry, 0, out)),
      ),
    ]),
    tail,
  ]);
}
