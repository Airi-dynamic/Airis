/** Shared lowering of the immutable inline model. */
export { protectDslInlineCode } from "./dsl-code-spans.mjs";
export { compileAnnotatedText, inlineCompilationStatistics, dslInlineText } from "./dsl-inline-model.mjs";
import { compileAnnotatedText } from "./dsl-inline-model.mjs";
import { semanticCodeOutput, tokenizeSemanticCode } from "../../../src/shared/dsl/semantic-code.mjs";
import { htmlOutput, hastOutput } from "../../domain/web-output.mjs";
import { readableGlyphOutput } from "../../../src/shared/dsl/dsl-glyphs.mjs";
/** Formatting boundary only: spaces inside a quoted literal, call or template
 * do not authorise splitting one chip into visually separate badges. No
 * declaration/type identity is inferred from the label or a section title. */
export function matrixCodeWrap(value) {
  const text = String(value),
    stack = [];
  let quote = "",
    escaped = false,
    outerSpace = false;
  const closes = { ")": "(", "]": "[", "}": "{", ">": "<" };
  for (const ch of text) {
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if ("([{<".includes(ch)) stack.push(ch);
    else if (closes[ch] && stack.at(-1) === closes[ch]) stack.pop();
    else if (/\s/u.test(ch) && !stack.length) outerSpace = true;
  }
  if (quote || stack.length) return /\s/u.test(text) ? "spaces" : "atomic";
  return outerSpace ? "spaces" : "atomic";
}
function inlineCodeKind(value) {
  const kinds = new Set(tokenizeSemanticCode(value).map((token) => token.kind));
  if (kinds.has("function")) return "function";
  if (kinds.has("constant")) return "constant";
  if (kinds.has("type")) return "type";
  if (["string", "number", "literal"].some((kind) => kinds.has(kind))) return "value";
  return kinds.has("operator") ? "expression" : "symbol";
}

export function annotatedTextOutput(value, options = {}, out = htmlOutput) {
  const model = compileAnnotatedText(value, options);
  const code = (text) =>
    options.path
      ? out.join(
          (text.match(/[^/\\]+[/\\]?|[/\\]/gu) ?? []).flatMap((part, index) => [
            ...(index ? [out.element("wbr")] : []),
            out.element("span", { class: "dsl-path-segment" }, [
              semanticCodeOutput(part, out, { atomic: true }),
            ]),
          ]),
        )
      : semanticCodeOutput(text, out, { atomic: options.atomic });
  const emit = (node) => {
    if (node.kind === "text")
      return model.role === "code"
        ? code(node.text)
        : options.path
          ? code(node.text)
          : readableGlyphOutput(node.text, out);
    if (node.kind === "code")
      return out.element(
        "code",
        {
          class: options.matrix ? "xt-tick mx-inline-code" : "xt-tick semantic-inline-code",
          ...(options.matrix
            ? { "data-code-kind": inlineCodeKind(node.text), "data-code-wrap": matrixCodeWrap(node.text) }
            : {}),
          ...((options.role ?? model.role) === "label" ? { title: node.text } : {}),
        },
        [code(node.text)],
      );
    if (node.kind === "break")
      return node.hard ? out.join([out.element("br"), out.text("\n")]) : out.text("\n");
    const tag = {
      strong: "strong",
      emphasis: "em",
      delete: "s",
      link: options.links === false ? "span" : "a",
    }[node.kind];
    const attrs =
      node.kind === "link" && options.links !== false
        ? { href: node.href, ...(node.title === null ? {} : { title: node.title }) }
        : {};
    return out.element(tag, attrs, node.children.map(emit));
  };
  const children = model.nodes.map(emit);
  return (options.role ?? model.role) === "comment"
    ? out.element("span", { "data-dsl-text-role": "comment" }, children)
    : out.join(children);
}
export function renderAnnotatedText(value, options = {}) {
  return annotatedTextOutput(value, options);
}
export function annotatedTextHast(value, options = {}) {
  return hastOutput.join([annotatedTextOutput(value, options, hastOutput)]);
}
export function renderDslInline(value, options = {}) {
  return renderAnnotatedText(value, options);
}
export function renderDslComment(value) {
  return renderAnnotatedText(value, { role: "comment" });
}

export function dslInlineNodes(value, { semantic = false } = {}) {
  const text = (text) => ({ type: "text", value: text });
  const convert = (node) => {
    if (node.kind === "text")
      return semantic
        ? tokenizeSemanticCode(node.text).map((part) =>
            part.kind === "plain"
              ? text(part.value)
              : {
                  type: "semanticInline",
                  data: { hName: "span", hProperties: { className: ["code-sem", "code-sem-" + part.kind] } },
                  children: [text(part.value)],
                },
          )
        : [text(node.text)];
    if (node.kind === "code") return [{ type: "inlineCode", value: node.text }];
    if (node.kind === "break") return [node.hard ? { type: "break" } : text("\n")];
    const children = node.children.flatMap(convert);
    return [
      node.kind === "link"
        ? { type: "link", url: node.href, title: node.title, children }
        : { type: { strong: "strong", emphasis: "emphasis", delete: "delete" }[node.kind], children },
    ];
  };
  return compileAnnotatedText(value).nodes.flatMap(convert);
}
