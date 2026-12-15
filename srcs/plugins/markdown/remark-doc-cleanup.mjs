/** Preserve accidental technical tags as text. */
import { visitSyntaxNodes } from "../../compiler/document/syntax/syntax-observation.mjs";
import { parseFragment } from "parse5";
import { isSectionEnd } from "../sections/section-boundary.mjs";

// A compatibility anchor is a document construct, never author-provided raw
// HTML. Require exactly the two quoted attributes, an empty body and a matching
// closing tag before producing a dedicated safe AST node.
function aliasOpening(value) {
  if (!/^<(a|div)(?:\s+(?:id|data-navigation-alias)=(?:"[^"<>]*"|'[^'<>]*')){2}\s*>$/u.test(value))
    return null;
  const node = parseFragment(value).childNodes[0];
  const attrs = Object.fromEntries(node.attrs.map(({ name, value }) => [name, value]));
  if (
    node.attrs.length !== 2 ||
    !attrs.id ||
    /[\s\u0000]/u.test(attrs.id) ||
    attrs["data-navigation-alias"] !== ""
  )
    return null;
  return { tag: node.tagName, id: attrs.id };
}

export function lowerReaderMetadata(tree) {
  const aliasParents = new Set();
  visitSyntaxNodes(tree, "html", (node, index, parent) => {
    if ((parent?.type === "root" || parent?.type === "blogPost") && isSectionEnd(node)) {
      node.type = "sectionEnd";
      node.data = { hName: "div", hProperties: { dataSectionEnd: "" } };
      node.children = [];
      delete node.value;
      return;
    }
    // Coverage (including Context exemptions) reads the original syntax.
    // A flow comment may share its closing line with reader text. Consume
    // only complete leading comments, never examples inside literal tags.
    if (parent && node.value.trimStart().startsWith("<!--")) {
      let rest = node.value.trimStart();
      while (rest.startsWith("<!--")) {
        const end = rest.indexOf("-->", 4);
        if (end < 0) break;
        rest = rest.slice(end + 3).trimStart();
      }
      if (!rest) {
        parent.children.splice(index, 1);
        return index;
      }
      node.value = rest;
      return;
    }
    const complete = /^(<(a|div)\s[^>]*>)[\t\r\n ]*<\/\2>[\t\r\n ]*$/u.exec(node.value);
    let alias = complete && aliasOpening(complete[1]);
    if (!alias && parent) {
      const opening = aliasOpening(node.value);
      let end = index + 1;
      while (parent.children[end]?.type === "text" && /^[\t\r\n ]*$/u.test(parent.children[end].value)) end++;
      if (
        opening &&
        parent.children[end]?.type === "html" &&
        parent.children[end].value === "</" + opening.tag + ">"
      ) {
        alias = opening;
        if (node.position && parent.children[end].position)
          node.position = { ...node.position, end: parent.children[end].position.end };
        parent.children.splice(index + 1, end - index);
      }
    }
    if (alias) {
      if (parent?.type === "paragraph") aliasParents.add(parent);
      node.type = "navigationAlias";
      node.data = { hName: alias.tag, hProperties: { id: alias.id, dataNavigationAlias: "" } };
      node.children = [];
      delete node.value;
      return;
    }
  });
  // Inline <a> is parsed as a paragraph. A standalone alias must not leave an
  // empty paragraph's margins in the page, or steal the following heading.
  for (const node of aliasParents) {
    if (
      node.children.some((child) => child.type === "navigationAlias") &&
      node.children.every(
        (child) => child.type === "navigationAlias" || (child.type === "text" && /^\s*$/u.test(child.value)),
      )
    ) {
      node.type = "navigationAliasGroup";
      node.data = { hName: "div", hProperties: { className: ["reader-navigation-aliases"] } };
    }
  }
}

export default function remarkDocCleanup() {
  return (tree) => {
    lowerReaderMetadata(tree);
    // Local document links target the generated HTML page. Keep external
    // repository Markdown, image assets, query strings and fragments intact.
    for (const kind of ["link", "definition"])
      visitSyntaxNodes(tree, kind, (node) => {
        const match = /^((?![a-z][a-z0-9+.-]*:|\/\/)[^?#]+)\.md([?#].*)?$/iu.exec(node.url ?? "");
        if (match) node.url = match[1] + ".html" + (match[2] ?? "");
      });
    // Author HTML remains text. Only the closed alias construct above is a
    // safe AST element; generated DSL HTML is created after this pass.
    visitSyntaxNodes(tree, "html", (node, index, parent) => {
      node.type = "text";
      delete node.children;
      // A literal block needs its own searchable owner. A bare text child
      // would attach its location to the page's outer article instead.
      if (parent?.type === "root" || parent?.type === "blogPost")
        parent.children[index] = { type: "paragraph", children: [node], position: node.position };
    });
  };
}
