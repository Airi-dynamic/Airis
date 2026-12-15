import { dslGlyphContents, dslGlyphOutput } from "./dsl-glyphs.mjs";
import { htmlOutput } from "../../../src/shared/wire/web-output.mjs";
/** Canonical SVG geometry; both encodings share shaft, head and paint order. */
export function dslArrowOutput(kind = "normal", className = "", out = htmlOutput) {
  if (kind === "rpc") return dslGlyphOutput("rpc-right", "dsl-arrow dsl-arrow-rpc " + className, out);
  const classes = ["dsl-arrow", "dsl-arrow-" + kind, className].filter(Boolean).join(" ");
  const path = (cls, d, extra = {}) => out.element("path", { class: cls, d, ...extra });
  const line = (d, extra) => path("dsl-arrow-line", d, extra);
  const head = (transform) =>
    out.element("g", { class: "dsl-arrow-head", transform }, [dslGlyphContents("arrowhead", out)]);
  const lines =
    kind === "async"
      ? [line("M1 7H49", { "stroke-dasharray": "7 5" })]
      : kind === "bidirectional"
        ? [line("M7 7H49"), head("translate(11 2) scale(-1 1)")]
        : [line("M1 7H49")];
  return out.element(
    "svg",
    {
      class: classes,
      viewBox: "0 0 58 14",
      "aria-hidden": "true",
      focusable: "false",
    },
    [...lines, head("translate(47 2)")],
  );
}
