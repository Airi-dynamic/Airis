import { parseExpression } from "@babel/parser";

export function jsonTree(text) {
  const value = JSON.parse(text);
  const tree = parseExpression(text, { strictMode: true });
  const nodes = [];
  const walk = (node, pointer) => {
    nodes.push({ pointer, line: node.loc.start.line - 1, end: node.loc.end.line - 1 });
    if (node.type === "ObjectExpression") {
      const keys = new Set();
      for (const property of node.properties) {
        const key = property.key.value;
        if (keys.has(key)) throw Error(`duplicate JSON key: ${pointer}/${key}`);
        keys.add(key);
        walk(property.value, pointer + "/" + String(key).replaceAll("~", "~0").replaceAll("/", "~1"));
      }
    } else if (node.type === "ArrayExpression")
      node.elements.forEach((item, i) => walk(item, pointer + "/" + i));
    else if (node.type === "NumericLiteral" || (node.type === "UnaryExpression" && node.operator === "-")) {
      const numeric = node.type === "NumericLiteral" ? node.value : -node.argument.value;
      if (Number.isInteger(numeric) && !Number.isSafeInteger(numeric))
        throw Error(`unsafe JSON integer: ${pointer}`);
    }
  };
  walk(tree, "");
  return { value, nodes };
}
