import { isGeneratedWebUnit } from "../../compiler/document/domain/generated-web.mjs";
import { semanticCodeNodes } from "../../src/shared/dsl/semantic-code.mjs";

/**
 * Add editor-like lexical hierarchy to Markdown inline code.  Fenced code is
 * deliberately excluded because Shiki owns it.  A recursive walk avoids an
 * extra AST dependency and makes the preformatted boundary explicit.
 */
export default function rehypeSemanticInlineCode() {
  return (tree) => {
    const walk = (node, parent = null) => {
      if (!node || typeof node !== "object") return;
      // Generated Web units already carry their domain's text interpretation.
      // Do not reinterpret locator/identity chips or repeat lexical work.
      if (isGeneratedWebUnit(node)) return;
      const isElement = node.type === "element";
      // No descendant of pre can be inline code. Do not walk the potentially
      // millions of token nodes owned by the fenced-code renderer.
      if (isElement && node.tagName === "pre") return;
      if (isElement && node.tagName === "code") {
        const role = node.properties?.dataInlineCodeRole ?? node.properties?.["data-inline-code-role"];
        const detailRole =
          parent?.properties?.dataDslDetailKind ?? parent?.properties?.["data-dsl-detail-kind"];
        // A source-row address is a locator, not programming-language code.
        // This applies equally to parsed HTML and compiler-owned HAST.
        if (role === "source" || role === "location" || detailRole === "source") return;
        const ownedClasses = node.properties?.className ?? [];
        // DSL lowering owns even plain/Chinese code chips. The presence of
        // token spans is not a reliable completion marker for lexical work.
        if (
          (Array.isArray(ownedClasses) ? ownedClasses : String(ownedClasses).split(/\s+/u)).includes(
            "xt-tick",
          )
        )
          return;
        const children = node.children ?? [];
        if (children.every((child) => child.type === "text")) {
          const value = children.map((child) => child.value).join("");
          node.properties ??= {};
          const classes = Array.isArray(node.properties.className)
            ? node.properties.className
            : String(node.properties.className ?? "")
                .split(/\s+/u)
                .filter(Boolean);
          if (!classes.includes("semantic-inline-code")) classes.push("semantic-inline-code");
          node.properties.className = classes;
          node.children = semanticCodeNodes(value);
        }
        return;
      }
      for (const child of node.children ?? []) walk(child, node);
      if (
        isElement &&
        (node.tagName === "p" ||
          node.tagName === "li" ||
          (node.tagName === "span" && node.properties?.className?.includes("reader-list-line")))
      ) {
        const children = node.children;
        for (let index = 0; index + 1 < children.length; index++) {
          const code = children[index],
            following = children[index + 1];
          if (
            code.tagName !== "code" ||
            !code.properties?.className?.includes("semantic-inline-code") ||
            !code.children.at(-1)?.children?.some((child) => child.tagName === "wbr") ||
            following.type !== "text"
          )
            continue;
          const punctuation = /^[，。；：！？、）》】〕〉」』”’]+/u.exec(following.value)?.[0];
          if (!punctuation) continue;
          children[index] = {
            type: "element",
            tagName: "span",
            properties: { className: ["inline-code-punctuation"] },
            children: [
              code,
              {
                type: "element",
                tagName: "span",
                properties: {},
                children: [{ type: "text", value: punctuation }],
              },
            ],
          };
          following.value = following.value.slice(punctuation.length);
          if (!following.value) children.splice(index + 1, 1);
        }
      }
    };
    walk(tree);
  };
}
