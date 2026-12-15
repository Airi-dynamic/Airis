import { readFile, writeFile } from "node:fs/promises";
import { format } from "prettier";
import { parseFragment } from "parse5";
import { dslGlyphNames } from "../src/shared/dsl/dsl-glyph-names.mjs";

/** SVG masters produce a small portable tree for Node, HAST and browser output. */
export async function generateDslGlyphs() {
  const shape = (node) =>
    node.tagName
      ? {
          tag: node.tagName,
          attributes: Object.fromEntries(node.attrs.map(({ name, value }) => [name, value])),
          children: node.childNodes.filter((child) => child.tagName).map(shape),
        }
      : null;
  const glyphs = Object.fromEntries(
    await Promise.all(
      dslGlyphNames.map(async (name) => {
        const source = await readFile(new URL(`../src/assets/dsl/${name}.svg`, import.meta.url), "utf8");
        const svg = parseFragment(source).childNodes.find((node) => node.tagName === "svg");
        if (!svg) throw Error(`Missing SVG root: ${name}`);
        return [name, shape(svg)];
      }),
    ),
  );
  const target = new URL("../src/shared/dsl/dsl-glyphs.generated.mjs", import.meta.url);
  const contents = await format(
    `// Generated from srcs/src/assets/dsl/*.svg. Edit the SVG masters.\nexport const dslGlyphs = ${JSON.stringify(glyphs, null, 2)};\n`,
    { parser: "babel", printWidth: 110 },
  );
  const previous = await readFile(target, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
  if (previous !== contents) await writeFile(target, contents);
}
