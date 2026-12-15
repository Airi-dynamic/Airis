import { symbolBreakParts } from "../navigation/symbol-breaks.mjs";
/**
 * Lightweight, language-agnostic semantic highlighting for short symbols.
 *
 * Full fenced code continues to use Shiki.  This module is deliberately small:
 * tree labels and prose inline-code rarely carry a language info string, but do
 * contain enough lexical evidence (call parentheses, C++ qualifiers, literals,
 * member access and identifier casing) to recover the useful editor hierarchy.
 * It is the single classification path used by Markdown and custom DSL blocks.
 */

import { readableGlyphOutput } from "./dsl-glyphs.mjs";
import { htmlOutput } from "../wire/web-output.mjs";
const KEYWORDS = new Set([
  "alignas",
  "alignof",
  "async",
  "auto",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "constexpr",
  "continue",
  "co_await",
  "co_return",
  "co_yield",
  "decltype",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "false",
  "final",
  "for",
  "func",
  "function",
  "if",
  "implements",
  "import",
  "interface",
  "let",
  "match",
  "namespace",
  "new",
  "nil",
  "noexcept",
  "nullptr",
  "override",
  "private",
  "protected",
  "public",
  "return",
  "sizeof",
  "static",
  "struct",
  "switch",
  "template",
  "this",
  "throw",
  "true",
  "try",
  "type",
  "typename",
  "using",
  "var",
  "virtual",
  "while",
]);

const LITERALS = new Set(["null", "undefined", "none", "None", "NaN", "Infinity"]);
const OPERATORS = [
  "<=>",
  "<<=",
  ">>=",
  "...",
  "::",
  "->",
  "=>",
  "==",
  "!=",
  "<=",
  ">=",
  "&&",
  "||",
  "++",
  "--",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "<<",
  ">>",
  "??",
  "?.",
  "&",
  "|",
  "^",
  "~",
  "+",
  "-",
  "*",
  "/",
  "%",
  "=",
  "!",
  "<",
  ">",
  "?",
  ":",
  ".",
  "(",
  ")",
  "[",
  "]",
  "{",
  "}",
  ",",
  ";",
];

const IDENT_START = /[A-Za-z_$]/u;
const IDENT_PART = /[A-Za-z0-9_$]/u;
const NUMBER_START = /[0-9]/u;

function readQuoted(source, start) {
  const quote = source[start];
  let index = start + 1;
  while (index < source.length) {
    if (source[index] === "\\") index += 2;
    else if (source[index++] === quote) break;
  }
  return index;
}

/** @returns {{value:string, kind:string}[]} */
export function tokenizeSemanticCode(value) {
  const source = String(value ?? "");
  const tokens = [];
  let index = 0;
  while (index < source.length) {
    const start = index;
    const char = source[index];
    if (/\s/u.test(char)) {
      while (index < source.length && /\s/u.test(source[index])) index++;
      tokens.push({ value: source.slice(start, index), kind: "plain" });
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      index = readQuoted(source, index);
      tokens.push({ value: source.slice(start, index), kind: "string" });
      continue;
    }
    if (NUMBER_START.test(char)) {
      index++;
      while (index < source.length && /[\w.]/u.test(source[index])) index++;
      tokens.push({ value: source.slice(start, index), kind: "number" });
      continue;
    }
    if (IDENT_START.test(char)) {
      index++;
      while (index < source.length && IDENT_PART.test(source[index])) index++;
      tokens.push({ value: source.slice(start, index), kind: "identifier" });
      continue;
    }
    const operator = OPERATORS.find((candidate) => source.startsWith(candidate, index));
    if (operator) {
      index += operator.length;
      tokens.push({ value: operator, kind: "operator" });
      continue;
    }
    index++;
    tokens.push({ value: source.slice(start, index), kind: "plain" });
  }

  const significant = (from, step) => {
    for (let cursor = from + step; cursor >= 0 && cursor < tokens.length; cursor += step) {
      if (tokens[cursor].kind !== "plain" || !/^\s+$/u.test(tokens[cursor].value)) return tokens[cursor];
    }
    return null;
  };
  for (let cursor = 0; cursor < tokens.length; cursor++) {
    const token = tokens[cursor];
    if (token.kind !== "identifier") continue;
    const previous = significant(cursor, -1);
    const next = significant(cursor, 1);
    if (KEYWORDS.has(token.value)) token.kind = "keyword";
    else if (LITERALS.has(token.value)) token.kind = "literal";
    else if (next?.value === "(") token.kind = "function";
    else if (next?.value === "::") token.kind = /^[A-Z]/u.test(token.value) ? "type" : "namespace";
    else if (previous?.value === "." || previous?.value === "->") token.kind = "property";
    else if (/^[A-Z][A-Z0-9_]*$/u.test(token.value) && token.value.length > 1) token.kind = "constant";
    else if (/^[A-Z][A-Za-z0-9]*$/u.test(token.value)) token.kind = "type";
    else token.kind = "symbol";
  }
  return tokens;
}

const CODE_BREAK_AFTER = new Set(["::", "->", ".", "(", "[", "{", "<", ",", "=", "+", "&&", "||"]);
function breakAfterCodeToken(tokens, index) {
  const token = tokens[index];
  if (token.kind !== "operator" || !CODE_BREAK_AFTER.has(token.value)) return false;
  // Empty delimiters belong to their name, rather than an orphan closing glyph.
  return { "(": ")", "[": "]", "{": "}" }[token.value] !== tokens[index + 1]?.value;
}
export function semanticCodeNodes(value) {
  const tokens = tokenizeSemanticCode(value);
  const renderToken = (index) => {
    const token = tokens[index];
    const node =
      token.kind === "plain"
        ? { type: "text", value: token.value }
        : {
            type: "element",
            tagName: "span",
            properties: { className: ["code-sem", `code-sem-${token.kind}`] },
            children:
              token.kind === "string"
                ? token.value
                    .split(/(\s+)/u)
                    .filter(Boolean)
                    .map((part) =>
                      /\s/u.test(part)
                        ? { type: "text", value: part }
                        : {
                            type: "element",
                            tagName: "span",
                            properties: { className: ["code-sem-string-part"] },
                            children: [{ type: "text", value: part }],
                          },
                    )
                : token.kind === "operator"
                  ? [{ type: "text", value: token.value }]
                  : symbolBreakParts(token.value).flatMap((part, at) => {
                      const unit = {
                        type: "element",
                        tagName: "span",
                        properties: { className: ["code-sem-part"] },
                        children: [{ type: "text", value: part }],
                      };
                      return at
                        ? [{ type: "element", tagName: "wbr", properties: {}, children: [] }, unit]
                        : [unit];
                    }),
          };
    return breakAfterCodeToken(tokens, index)
      ? [node, { type: "element", tagName: "wbr", properties: {}, children: [] }]
      : [node];
  };
  const nodes = [];
  for (let index = 0; index < tokens.length; index++) {
    const fragment = renderToken(index);
    // Keep the call's empty delimiter pair inside the same wrapping unit as
    // its name, with the original lexical roles and internal break points.
    if (
      tokens[index].kind === "function" &&
      tokens[index + 1]?.value === "(" &&
      tokens[index + 2]?.value === ")"
    ) {
      fragment[0].children.push(...renderToken(index + 1), ...renderToken(index + 2));
      index += 2;
    }
    nodes.push(...fragment);
  }
  return nodes;
}

export function semanticCodeOutput(value, out = htmlOutput, { atomic = false } = {}) {
  return out.join(
    tokenizeSemanticCode(value).map((token, index, tokens) => {
      if (token.kind === "plain") return readableGlyphOutput(token.value, out);
      const children =
        token.kind === "string"
          ? token.value
              .split(/(\s+)/u)
              .filter(Boolean)
              .map((part) =>
                /\s/u.test(part)
                  ? out.text(part)
                  : out.element("span", { class: "code-sem-string-part" }, [readableGlyphOutput(part, out)]),
              )
          : token.kind === "operator"
            ? [readableGlyphOutput(token.value, out)]
            : symbolBreakParts(token.value).flatMap((part, at) => {
                const unit = out.element("span", { class: "code-sem-part" }, [
                  readableGlyphOutput(part, out),
                ]);
                return at && !atomic ? [out.element("wbr", {}, []), unit] : [unit];
              });
      const span = out.element("span", { class: "code-sem code-sem-" + token.kind }, children);
      // A qualifier joins identities, but is also a legal line opportunity.
      // Keep each identifier and multi-character operator intact.
      return !atomic && breakAfterCodeToken(tokens, index)
        ? out.join([span, out.element("wbr", {}, [])])
        : span;
    }),
  );
}
export function renderSemanticCode(value) {
  return semanticCodeOutput(value);
}

export { normalizeTreeCallable } from "../figures/tree-callable.mjs";
