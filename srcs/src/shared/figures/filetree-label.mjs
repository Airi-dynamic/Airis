// File identities and their responsibilities are different text roles. Keep
// legacy path + prose input readable, and offer the same conservative split to
// corpus maintenance. Never infer a boundary inside a declaration or code span.
const EXTENSION =
  /\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|go|js|jsx|ts|tsx|vue|py|rs|java|proto|md|yaml|yml|json|toml|xml|txt|sh|cmake|sql)$/iu;
const SPECIAL = /(?:^|\/)(?:Makefile|Dockerfile|BUILD|WORKSPACE|LICENSE|CMakeLists\.txt)$/u;
// Caller protects Markdown code spans first. A whitespace-delimited comment
// or a marker after a closed signature is unambiguous; URLs and bare // notes
// remain intact. A comment's arrows cannot become a type suffix.
export function splitFiletreeInlineComment(label) {
  const match = /(?:\s+|(?<=[)\]]))\/\/\s*(.+)$/u.exec(label);
  if (!match) return null;
  const identity = label.slice(0, match.index).trimEnd();
  return identity ? { label: identity, description: match[1].trim() } : null;
}
// Legacy inventories often omit the spaces around the prose separator. A
// single colon followed by Chinese explanation is not a C++ scope operator.
// Caller protects code spans first; keep URLs, declarations and ambiguous
// Chinese prefixes intact rather than guessing their identity.
export function splitFiletreeColonDescription(label) {
  const match = /(?<!:):\s*(?=[\p{Script=Han}])/u.exec(label);
  if (!match) return null;
  const identity = label.slice(0, match.index).trimEnd();
  if (!identity || /[\p{Script=Han}<>()[\]{}]|:\/\//u.test(identity)) return null;
  return { label: identity, description: label.slice(match.index + 1).trim() };
}
function pathToken(token) {
  const value = token.replace(/[、,，]+$/u, "");
  if (!value || /[`<>()[\]{}=]|::|:\/\//u.test(value)) return false;
  return EXTENSION.test(value) || SPECIAL.test(value) || /\/(?:\*)?$/u.test(value);
}
export function splitFiletreePathDescription(label) {
  const value = String(label ?? "");
  const tokens = [...value.matchAll(/\S+/gu)];
  if (tokens.length < 2 || !pathToken(tokens[0][0])) return null;
  let boundary = tokens[0].index + tokens[0][0].length;
  // A comma/ideographic-comma explicitly connects a list of path atoms.
  for (let i = 1; i < tokens.length - 1; i++) {
    if (!/[、,，]$/u.test(tokens[i - 1][0]) || !pathToken(tokens[i][0])) break;
    boundary = tokens[i].index + tokens[i][0].length;
  }
  const description = value.slice(boundary).trim();
  return description ? { label: value.slice(0, boundary), description } : null;
}
export function isFiletreeCodeRegion(label) {
  // Structural grouping names are prose, not guessed program identifiers.
  return /^(?:namespace|class|struct|union|enum|template|extern)\b/u.test(label.trim());
}

export function filetreePathListParts(label) {
  const separated = label.match(/\S+\s*/gu) ?? [];
  if (separated.length > 1 && separated.every((part) => pathToken(part.trim()))) return separated;
  if (!pathToken(label.replace(/\s+/gu, ""))) return null;
  // Shorthand file lists use foo.go/bar.go or comma-separated complete paths.
  // Directory separators inside one path and program identifiers stay intact.
  const parts = label.split(/(?<=\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|go|js|ts|py|rs|java|proto)\/)|(?<=[、,，])/u);
  return parts.length > 1 ? parts : null;
}

// A member inventory contains several atoms, unlike a file path or a single
// signature. Expose declared inventory boundaries between complete names;
// never split directories, code literals, expressions, or template arguments.
export function filetreeSymbolListParts(label) {
  // Prose inventories also enumerate two or more plain names with 、. Keep
  // each name atomic and the authored separator attached to its predecessor.
  const names = label.split("、");
  const identifier = /^(?:[A-Za-z_$][\w$]*::)*~?[A-Za-z_$][\w$]*$/u;
  if (names.length > 1 && names.every((name) => identifier.test(name.trim()))) return label.split(/(?<=、)/u);
  const match = /^((?:\[private(?:\s+成员)?\]\s*)?(?:[\p{Script=Han}]+[:：]\s*)?)(.+)$/u.exec(label);
  if (!match) return null;
  const atoms = match[2].split("/");
  if (atoms.length < 3) return null;
  // Keep each qualified name, destructor and complete argument list intact.
  // Slashes inside arguments/literals/templates are not inventory boundaries.
  const atom = /^(?:(?:[A-Za-z_$][\w$]*::)*~?[A-Za-z_$][\w$]*)(?:\([^/()[\]{}<>"'`]*\))?$/u;
  if (!atoms.every((value, index) => atom.test(value) || (value === "..." && index === atoms.length - 1)))
    return null;
  const parts = match[2].split(/(?<=\/)/u);
  parts[0] = (match[1] ?? "") + parts[0];
  return parts;
}
