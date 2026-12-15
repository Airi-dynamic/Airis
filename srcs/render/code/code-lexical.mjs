/** Preserve TextMate lexical roles independently of theme colors. */
export function lexicalTokenType(token) {
  let type = 0;
  for (const scope of token.explanation?.[0]?.scopes ?? []) {
    const name = scope.scopeName;
    if (/^meta\.embedded|^meta\.interpolation/u.test(name)) type = 0;
    else if (/^comment(?:\.|$)/u.test(name)) type = 1;
    else if (/^string\.(?:regexp|regex)/u.test(name)) type = 3;
    else if (/^string(?:\.|$)/u.test(name)) type = 2;
  }
  return type;
}
export const lexicalTransformer = {
  name: "reader-lexical-roles",
  span(node, _line, _column, _parent, token) {
    node.properties.dataAiriTokenType = lexicalTokenType(token);
  },
};
