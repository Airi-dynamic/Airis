import { dslGlyphOutput } from "../../dsl/presentation/dsl-glyphs.mjs";
import {
  noteInlineOutput,
  sourcesInlineOutput,
  sourceToggleOutput,
} from "../../dsl/syntax/dsl-annotations.mjs";
import { annotatedTextOutput } from "../../dsl/syntax/dsl-inline.mjs";
import { prepareFiletreeIR } from "./filetree-ir.mjs";
import { htmlOutput } from "../../domain/web-output.mjs";
export {
  FiletreeSyntaxError,
  isFiletreeDirectorySource,
  parseFiletree,
  validateFiletreeModel,
} from "./filetree-model.mjs";

const KIND_LABEL = { dir: "DIR", file: "FILE", region: "REGION", symbol: "SYMBOL" };

function nodeRowOutput(node, depth, out) {
  const el = out.element;
  const commentOnly = node.role === "comment";
  const hasComment = Boolean(node.description || node.annotations.note);
  return el(
    "span",
    {
      class: `xt-row ft-row${commentOnly ? " ft-comment-only" : ""}${node.important ? " is-hot" : ""}${hasComment ? " has-tree-comment" : ""}`,
      "data-ft-kind": node.kind,
      "data-tree-depth": depth,
      ...(node.children.length ? {} : { tabindex: "0" }),
    },
    [
      el("span", { class: "xt-tree-primary ft-primary" }, [
        el("span", { class: "xt-main ft-main" }, [
          el("i", { class: "xt-tgl" + (node.children.length ? "" : " xt-tgl-none"), "aria-hidden": "true" }),
          commentOnly
            ? null
            : el("span", { class: "ft-kind ft-kind-" + node.kind, "aria-label": KIND_LABEL[node.kind] }, [
                node.kind === "dir" || node.kind === "file"
                  ? dslGlyphOutput(node.kind === "dir" ? "folder" : "file", "ft-kind-glyph", out)
                  : null,
                node.kind === "dir" || node.kind === "file" ? null : out.text(KIND_LABEL[node.kind]),
              ]),
          el(
            "span",
            {
              class: "ft-label",
              "data-ft-label-role":
                node.labelRole || (node.kind === "dir" || node.kind === "file" ? "path" : "symbol"),
            },
            node.atoms
              ? node.atoms.flatMap((atom, index) => [
                  ...(index ? [el("wbr")] : []),
                  out.text(atom.source.match(/^\s+/u)?.[0] ?? ""),
                  el("span", { class: "ft-label-atom" }, [
                    annotatedTextOutput(
                      atom.source.trim(),
                      { role: "code", atomic: true, path: node.labelRole === "path-list" },
                      out,
                    ),
                  ]),
                  out.text(atom.source.match(/\s+$/u)?.[0] ?? ""),
                ])
              : [
                  annotatedTextOutput(
                    node.label,
                    { atomic: node.kind !== "region", path: node.kind === "dir" || node.kind === "file" },
                    out,
                  ),
                ],
          ),
        ]),
        node.type
          ? el("span", { class: "xt-type ft-type" }, [annotatedTextOutput(node.type, {}, out)])
          : null,
      ]),
      hasComment
        ? el("span", { class: "xt-tree-comment ft-comment" }, [
            node.description
              ? el("span", { class: "ft-description" }, [annotatedTextOutput(node.description, {}, out)])
              : null,
            noteInlineOutput(node.annotations, out),
          ])
        : null,
      node.annotations.sources.length
        ? el("span", { class: "xt-tree-sources", "data-search-boundary": true }, [
            sourcesInlineOutput(node.annotations, "", out),
          ])
        : null,
    ],
  );
}
function nodeOutput(node, depth, row, children, out) {
  const el = out.element;
  if (node.role === "comment")
    return el("li", { class: "xt-owned-prose", role: "none" }, [el("span", { role: "note" }, [row])]);
  if (!node.children.length) return el("li", { class: "xt-node xt-leaf" }, [row]);
  // Both the parent bridge and child guide inherit the same depth.
  return el("li", { class: "xt-node" }, [
    el("details", { open: true, style: "--xt-depth:" + depth }, [
      el("summary", {}, [row]),
      el("ul", { class: "xt-children" }, children),
    ]),
  ]);
}
function rootsOutput(nodes, out) {
  const result = [],
    pending = [{ nodes, index: 0, children: result, depth: 0, owner: null, row: null }];
  while (pending.length) {
    const current = pending.at(-1);
    if (current.index === current.nodes.length) {
      pending.pop();
      if (current.owner)
        pending
          .at(-1)
          .children.push(nodeOutput(current.owner, current.depth - 1, current.row, current.children, out));
      continue;
    }
    const node = current.nodes[current.index++],
      row = nodeRowOutput(node, current.depth, out);
    if (node.children.length)
      pending.push({
        nodes: node.children,
        index: 0,
        children: [],
        depth: current.depth + 1,
        owner: node,
        row,
      });
    else current.children.push(nodeOutput(node, current.depth, row, [], out));
  }
  return result;
}
export function filetreeSpecOutput(value, { header, prose }, out = htmlOutput) {
  const model = prepareFiletreeIR(value);
  const containsSources = (nodes) => {
    const pending = [nodes[Symbol.iterator]()];
    while (pending.length) {
      const next = pending.at(-1).next();
      if (next.done) {
        pending.pop();
        continue;
      }
      const node = next.value;
      if (node.annotations.sources.length) return true;
      if (node.children.length) pending.push(node.children[Symbol.iterator]());
    }
    return false;
  };
  const hasSources = containsSources(model.roots),
    el = out.element;
  return el(
    "div",
    {
      class: "custom-block xt filetree" + (hasSources ? " has-tree-sources" : ""),
      "data-filetree": true,
      "data-native-structure": "filetree",
    },
    [
      el("div", { class: "xt-head" }, [header, hasSources ? sourceToggleOutput(out) : null]),
      el("div", { class: "xt-scroll ft-scroll" }, [
        el("ul", { class: "xt-root ft-root" }, rootsOutput(model.roots, out)),
      ]),
      prose,
    ],
  );
}
