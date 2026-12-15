import { projectGlyphTexture, readingMapPalette } from "../../render/minimap/reading-map-glyphs.mjs";
import { parseFragment, serializeOuter } from "parse5";
import { jsonScript } from "./render.mjs";
import { gzipSync } from "node:zlib";

const attr = (n, k) => n.attrs?.find((a) => a.name === k)?.value ?? "";
const hasClass = (n, k) => attr(n, "class").split(/\s+/).includes(k);
/** Window only source rows. Fold chunks stay in the DOM as visibility owners. */
export function prepareDiffWindows(html, { budgetBytes = 32 * 1024 } = {}) {
  // The regex below only matches this exact opening tag. Most document pages
  // have no review body, so avoid running a whole-page regex over their text.
  if (!html.includes('<div class="rd-body">')) return html;
  const colors = readingMapPalette(html);
  let serial = 0;
  return html.replace(
    /<div class="rd-body">([\s\S]*?)<\/div><script type="application\/json" data-diff-model/g,
    (_, body) => {
      const fragment = parseFragment(body);
      const render = (nodes) => {
        const out = [];
        let nextRow;
        for (let i = 0; i < nodes.length;) {
          if (hasClass(nodes[i], "rd-row")) {
            const batch = [],
              rendered = [];
            let bytes = 0;
            while (i < nodes.length && batch.length < 64 && hasClass(nodes[i], "rd-row")) {
              if (!nextRow) {
                const row = serializeOuter(nodes[i]);
                nextRow = { row, size: Buffer.byteLength(row) };
              }
              const { row, size } = nextRow;
              // A source row is still an indivisible legacy delivery. Do not
              // combine many large rows merely because their count is small;
              // one oversized row still requires the horizontal range provider.
              if (batch.length && bytes + size > budgetBytes) break;
              batch.push(nodes[i++]);
              rendered.push(row);
              bytes += size;
              nextRow = undefined;
            }
            const content = rendered.join(""),
              id = `rd-window-${serial++}`;
            // Reuse the already parsed source rows before they leave the DOM.
            // This is a Web projection, with bounded actual source glyphs in the package.
            const codes = batch.map((row) => {
              const cell =
                row.childNodes?.find((node) => hasClass(node, "rd-after") && !hasClass(node, "rd-empty")) ??
                row.childNodes?.find((node) => hasClass(node, "rd-before"));
              const findCode = (node) => {
                if (hasClass(node, "rd-code-text")) return node;
                for (const child of node.childNodes ?? []) {
                  const found = findCode(child);
                  if (found) return found;
                }
                return null;
              };
              return { tagName: "code", childNodes: cell ? [findCode(cell)].filter(Boolean) : [] };
            });
            const shape = projectGlyphTexture(codes, colors);
            shape.weight = batch.length;
            shape.lines.forEach((line, index) => {
              line[0] = index;
            });
            const packedShape = gzipSync(Buffer.from(JSON.stringify(shape)), { level: 6, mtime: 0 }).toString(
              "base64",
            );
            const owners = [...content.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]),
              hidden = [];
            const collect = (n) => {
              if (attr(n, "id")) hidden.push(attr(n, "id"));
              for (const c of n.childNodes ?? []) collect(c);
            };
            for (const row of batch)
              if (hasClass(row, "rd-equal"))
                for (const cell of row.childNodes ?? []) if (hasClass(cell, "rd-before")) collect(cell);
            out.push(
              `<div id="${id}" class="rd-window" data-search-window data-reading-map-shape="${packedShape}" data-window-owners='${JSON.stringify(owners)}' data-window-unified-hidden='${JSON.stringify(hidden)}' style="min-height:${batch.length * 22}px"></div><script type="application/json" data-window-content="${id}" data-search-ignore>${jsonScript(content)}</script>`,
            );
          } else {
            const node = nodes[i++];
            if (
              hasClass(node, "rd-fold") ||
              hasClass(node, "rd-fold-chunk") ||
              attr(node, "id").endsWith("-body")
            ) {
              const shell = serializeOuter({ ...node, childNodes: [] }),
                at = shell.indexOf(">");
              out.push(shell.slice(0, at + 1) + render(node.childNodes ?? []) + shell.slice(at + 1));
            } else out.push(serializeOuter(node));
          }
        }
        return out.join("");
      };
      return (
        '<div class="rd-body">' +
        render(fragment.childNodes) +
        '</div><script type="application/json" data-diff-model'
      );
    },
  );
}
