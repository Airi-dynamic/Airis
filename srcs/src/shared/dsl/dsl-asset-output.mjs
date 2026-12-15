import { htmlOutput } from "../wire/web-output.mjs";
import { dslGlyphs } from "./dsl-glyphs.generated.mjs";
function glyph(name) {
  if (!Object.hasOwn(dslGlyphs, name)) throw Error(`Unknown DSL glyph: ${name}`);
  return dslGlyphs[name];
}
function emit(node, out) {
  return out.element(
    node.tag,
    node.attributes,
    node.children.map((child) => emit(child, out)),
  );
}
export function dslGlyphOutput(name, className = "", out = htmlOutput) {
  const svg = glyph(name);
  return out.element(
    "svg",
    {
      ...svg.attributes,
      class: `dsl-glyph dsl-glyph-${name} ${className}`.trim(),
      "aria-hidden": "true",
      focusable: "false",
      preserveAspectRatio: "xMidYMid meet",
    },
    svg.children.map((node) => emit(node, out)),
  );
}
export function dslGlyphContents(name, out = htmlOutput) {
  return out.join(glyph(name).children.map((node) => emit(node, out)));
}
