import MarkdownIt from "markdown-it";
import markdownItCjkFriendly from "markdown-it-cjk-friendly";
import { protectDslInlineCode } from "./dsl-code-spans.mjs";
import { isDeeplyFrozenRecord } from "../../domain/domain-record.mjs";
const plainInline = (value) => !/[\r\n\\`*_~[\]<>!&]/u.test(value);

const prose = new MarkdownIt({ html: false, linkify: false, typographer: false })
  .use(markdownItCjkFriendly)
  .disable(["image", "autolink"]);
const code = new MarkdownIt("zero", { html: false }).enable("backticks");
/** Preserve bare calls before Markdown consumes pointer/multiplication stars.
 * Explicit code and link destinations remain authoritative and untouched. */
function protectImplicitCalls(source) {
  const protectedCode = protectDslInlineCode(source);
  const text = protectedCode.text;
  let output = "",
    cursor = 0;
  const call = /[A-Za-z_$][\w$]*(?:(?:::|->|\.)[A-Za-z_$][\w$]*)*\(/gu;
  const destinations = [...text.matchAll(/\]\(/gu)].map((match) => {
    let depth = 1,
      end = match.index + 2,
      quote = "";
    for (; end < text.length && depth; end++) {
      const ch = text[end];
      if (ch === "\\") {
        end++;
        continue;
      }
      if (quote) {
        if (ch === quote) quote = "";
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
    }
    return [match.index + 1, end];
  });
  let match;
  while ((match = call.exec(text))) {
    const start = match.index;
    if (
      start < cursor ||
      /[\w$]/u.test(text[start - 1] ?? "") ||
      destinations.some(([a, b]) => start >= a && start < b)
    )
      continue;
    let end = call.lastIndex,
      depth = 1,
      quote = "";
    for (; end < text.length && depth; end++) {
      const ch = text[end];
      if (ch === "\n" || ch === "\r") break;
      if (ch === "\\") {
        end++;
        continue;
      }
      if (quote) {
        if (ch === quote) quote = "";
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
    }
    if (depth) continue;
    const expression = text.slice(start, end);
    if (expression.includes("\uE000")) continue;
    const tick = String.fromCharCode(96);
    const longest = Math.max(
      0,
      ...[...expression.matchAll(new RegExp(tick + "+", "gu"))].map((m) => m[0].length),
    );
    const run = tick.repeat(longest + 1);
    output += text.slice(cursor, start) + run + expression + run;
    cursor = end;
    call.lastIndex = end;
  }
  return protectedCode.restore(output + text.slice(cursor));
}

/** Unambiguous ASCII operator runs/globs are literal code, not emphasis.
 * CommonMark *word* and **strong** remain prose; explicit code is masked. */
function protectBareExpressions(source) {
  const protectedCode = protectDslInlineCode(source),
    text = protectedCode.text;
  const destinations = [...text.matchAll(/\]\([^\n]*?\)/gu)].map((m) => [m.index, m.index + m[0].length]);
  const literal =
    /(?:[A-Za-z_$][\w$]*|\d+(?:\.\d+)?)(?:\*{1,2}(?:[A-Za-z_$][\w$]*|\d+(?:\.\d+)?))+|[A-Za-z_$][\w$]*\*|\*+(?:\/[\w.*-]+|\.[\w.-]+)/gu;
  let output = "",
    cursor = 0,
    match;
  const tick = String.fromCharCode(96);
  while ((match = literal.exec(text))) {
    if (
      /[\w*$]/u.test(text[match.index - 1] ?? "") ||
      destinations.some(([a, b]) => match.index >= a && match.index < b) ||
      (match[0].endsWith("*") && text[literal.lastIndex] === "*")
    )
      continue;
    output += text.slice(cursor, match.index) + tick + match[0] + tick;
    cursor = literal.lastIndex;
  }
  return protectedCode.restore(output + text.slice(cursor));
}

const accepted = new WeakSet();
const roles = new Set(["prose", "label", "comment", "code"]);
const freeze = (value) => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
};

function validateAnnotatedStructure(value) {
  if (accepted.has(value)) return value;
  if (
    !value ||
    value.version !== 1 ||
    !roles.has(value.role) ||
    typeof value.source !== "string" ||
    typeof value.language !== "string" ||
    !Array.isArray(value.nodes)
  )
    throw Error("invalid annotated text");
  const visiting = new Set();
  const check = (nodes) => {
    if (!Array.isArray(nodes) || visiting.has(nodes)) throw Error("invalid inline children");
    visiting.add(nodes);
    for (const node of nodes) {
      if (!node || typeof node !== "object") throw Error("invalid inline node");
      if (node.kind === "text" || node.kind === "code") {
        if (typeof node.text !== "string") throw Error("invalid inline text");
      } else if (node.kind === "break") {
        if (typeof node.hard !== "boolean") throw Error("invalid inline break");
      } else if (["strong", "emphasis", "delete", "link"].includes(node.kind)) {
        if (
          node.kind === "link" &&
          (typeof node.href !== "string" ||
            !prose.validateLink(node.href) ||
            !(node.title === null || typeof node.title === "string"))
        )
          throw Error("invalid inline link");
        check(node.children);
      } else throw Error("unknown inline node: " + node.kind);
    }
    visiting.delete(nodes);
  };
  check(value.nodes);
  return value;
}

/** Wire nodes are a projection of the authored string, not a second source of
 * truth. Shape validation alone would allow a cache to silently drop words. */
export function validateAnnotatedText(value) {
  if (accepted.has(value)) return value;
  validateAnnotatedStructure(value);
  const equal = (left, right) =>
    left.length === right.length &&
    left.every((node, index) => {
      const expected = right[index];
      if (node.kind !== expected.kind) return false;
      if (node.kind === "text" || node.kind === "code") return node.text === expected.text;
      if (node.kind === "break") return node.hard === expected.hard;
      return (
        (node.kind !== "link" || (node.href === expected.href && node.title === expected.title)) &&
        equal(node.children, expected.children)
      );
    });
  if (!equal(value.nodes, parse(value.source, value.role, value.language).nodes))
    throw Error("annotated text does not match its source and role");
  if (isDeeplyFrozenRecord(value)) accepted.add(value);
  return value;
}

function parse(source, role, language) {
  const nodes = [],
    stack = [nodes],
    parser = role === "code" ? code : prose;
  if ((role === "code" && !source.includes(String.fromCharCode(96))) || plainInline(source))
    nodes.push({ kind: "text", text: source });
  else
    for (const token of parser.parseInline(
      role === "code" ? source : protectBareExpressions(protectImplicitCalls(source)),
      {},
    )[0]?.children ?? []) {
      const current = stack.at(-1);
      if (token.nesting === -1) {
        stack.pop();
        continue;
      }
      if (token.nesting === 1) {
        const node =
          token.type === "link_open"
            ? {
                kind: "link",
                href: token.attrGet("href"),
                title: token.attrGet("title") ?? null,
                children: [],
              }
            : {
                kind:
                  token.type === "strong_open" ? "strong" : token.type === "em_open" ? "emphasis" : "delete",
                children: [],
              };
        current.push(node);
        stack.push(node.children);
      } else if (token.type === "code_inline") current.push({ kind: "code", text: token.content });
      else if (token.type === "softbreak" || token.type === "hardbreak")
        current.push({ kind: "break", hard: token.type === "hardbreak" });
      else current.push({ kind: "text", text: token.content });
    }
  return { version: 1, role, language, source, nodes };
}

/** A bounded syntax cache, not a persistent query per short word. Role and
 * language belong to identity; occurrence coordinates belong to the owner. */
export function createInlineCompiler({ maxEntries = 2048, maxCharacters = 524288 } = {}) {
  if (
    !Number.isSafeInteger(maxEntries) ||
    maxEntries < 0 ||
    !Number.isSafeInteger(maxCharacters) ||
    maxCharacters < 0
  )
    throw Error("invalid inline cache budget");
  const cache = new Map();
  let retainedCharacters = 0,
    parses = 0,
    parsedCharacters = 0,
    reused = 0;
  const compile = (value, { role = "prose", language = "" } = {}) => {
    if (value && typeof value === "object") {
      validateAnnotatedText(value);
      if (accepted.has(value)) return value;
      // A serialized validation flag is not a certificate. Capture external
      // values without freezing the caller's object or retaining mutable data.
      const captured = freeze(structuredClone(value));
      accepted.add(captured);
      return captured;
    }
    if (!roles.has(role) || typeof language !== "string") throw Error("invalid inline context");
    const source = String(value ?? ""),
      key = JSON.stringify([role, language, source]);
    const hit = cache.get(key);
    if (hit) {
      reused++;
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    parses++;
    parsedCharacters += source.length;
    const result = freeze(validateAnnotatedStructure(parse(source, role, language)));
    accepted.add(result);
    if (source.length <= maxCharacters && maxEntries > 0) {
      cache.set(key, result);
      retainedCharacters += source.length;
      while (cache.size > maxEntries || retainedCharacters > maxCharacters) {
        const first = cache.keys().next().value;
        retainedCharacters -= cache.get(first).source.length;
        cache.delete(first);
      }
    }
    return result;
  };
  return Object.freeze({
    compile,
    statistics: () => ({ parses, parsedCharacters, reused, entries: cache.size, retainedCharacters }),
  });
}
const compiler = createInlineCompiler();
export const compileAnnotatedText = compiler.compile;
export const inlineCompilationStatistics = compiler.statistics;

export function annotatedTextValue(value) {
  const text = validateAnnotatedText(value);
  const flatten = (node) =>
    node.kind === "break" ? "\n" : (node.text ?? node.children.map(flatten).join(""));
  return text.nodes.map(flatten).join("");
}

/** Text-only lowering shares the exact implementation with presentation callers. */
export function dslInlineText(value) {
  return annotatedTextValue(compileAnnotatedText(value));
}
