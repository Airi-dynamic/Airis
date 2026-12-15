import { htmlOutput } from "../wire/web-output.mjs";
/** The original Unicode stays selectable; SVG supplies font-independent ink. */
export function readableGlyphOutput(value, out = htmlOutput) {
  return out.join(
    String(value ?? "")
      .split(/([✅❌]\uFE0F?)/gu)
      .map((part) => {
        if (!/^[✅❌]\uFE0F?$/u.test(part)) return out.text(part);
        const shape = part.startsWith("✅") ? "M3 8l3 3 7-8" : "M4 4l8 8M12 4l-8 8";
        return out.element("span", { class: "dsl-readable-glyph", "data-dsl-inline-box": "glyph" }, [
          out.element("span", { class: "dsl-readable-glyph-text" }, [out.text(part)]),
          out.element("svg", { viewBox: "0 0 16 16", "aria-hidden": "true", focusable: "false" }, [
            out.element("path", { d: shape }),
          ]),
        ]);
      }),
  );
}
