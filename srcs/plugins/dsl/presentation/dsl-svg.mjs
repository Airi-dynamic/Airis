import { htmlOutput } from "../../domain/web-output.mjs";
import { dslGlyphContents } from "./dsl-glyphs.mjs";
/** Same shaft endpoint and head profile for dynamic diagrams and static glyphs. */
export function dslMarkerOutput(id, { size = 8 } = {}, out = htmlOutput) {
  if (!Number.isFinite(size) || size <= 0) throw new TypeError("SVG marker size must be positive");
  return out.element(
    "marker",
    {
      id,
      viewBox: "0 0 10 10",
      refX: "8.5",
      refY: "5",
      markerUnits: "userSpaceOnUse",
      markerWidth: size,
      markerHeight: size,
      orient: "auto-start-reverse",
    },
    [dslGlyphContents("arrowhead", out)],
  );
}
