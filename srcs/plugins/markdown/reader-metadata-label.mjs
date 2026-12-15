import { dslGlyphOutput } from "../dsl/presentation/dsl-glyphs.mjs";

const labels = {
  primary: { title: "主要符号", glyph: "symbol-primary" },
  secondary: { title: "次要符号", glyph: "symbol-secondary" },
  file: { title: "文件来源", glyph: "file" },
};

export function readerMetadataLabelOutput(kind, className, out, properties = {}) {
  const { title, glyph } = labels[kind];
  const label = properties.title ?? title;
  return out.element(
    "span",
    {
      class: `${className} reader-metadata-label reader-metadata-label--${kind}`,
      ...properties,
      title: label,
    },
    [
      dslGlyphOutput(glyph, "reader-metadata-glyph", out),
      out.element("span", { class: "sr-only" }, [out.text(label)]),
    ],
  );
}
