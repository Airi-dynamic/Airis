import { visit } from "unist-util-visit";
import { visitSyntaxNodes } from "../../compiler/document/syntax/syntax-observation.mjs";
import { ACTIVE_DSL_FENCES, detailsFence } from "../sections/custom-block-fences.mjs";
import { mediaFences } from "./media-fence.mjs";
import { parseDetailsBody } from "./details-markdown.mjs";

const element = (hName, className, children) => ({
  type: "readerDetailElement",
  data: { hName, hProperties: { className } },
  children,
});

export default function remarkDetails() {
  return (tree) => {
    visitSyntaxNodes(tree, "code", (node, index, parent) => {
      if (node.lang !== detailsFence || !parent) return;
      const body = parseDetailsBody(node.value);
      visit(body, (child) => {
        // The fragment's offsets are relative to the fence body. Its enclosing
        // block owns the real document position and compiled reading unit.
        delete child.position;
        if (child.type === "heading") {
          child.type = "paragraph";
          child.children = [{ type: "strong", children: child.children }];
        }
        if (
          child.type === "code" &&
          child.lang !== detailsFence &&
          !mediaFences.includes(child.lang) &&
          ACTIVE_DSL_FENCES.has(child.lang)
        )
          child.lang = "text";
      });
      const title = node.meta?.trim() || "详细说明";
      parent.children[index] = {
        ...element(
          "div",
          ["custom-block", "reader-block-shell", "reader-details"],
          [
            element(
              "details",
              ["reader-block"],
              [
                element(
                  "summary",
                  ["reader-block-toggle"],
                  [element("span", ["reader-block-title"], [{ type: "text", value: title }])],
                ),
                element("div", ["reader-details-body"], body.children),
              ],
            ),
          ],
        ),
        type: "readerDetails",
        position: node.position,
      };
      // Visit a replacement on the next pass so nested details fences also
      // enter the ordinary Markdown pipeline.
      return index;
    });
  };
}
