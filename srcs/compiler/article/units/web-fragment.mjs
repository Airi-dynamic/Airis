import { prepareCodeHtml, tokenRules, CODE_HTML_VERSION } from "../../../render/code/prepare-code-html.mjs";
import { prepareBlockFolds } from "../../../render/content/prepare-block-folds.mjs";
const articleOpen = '<article class="content">';
const articleClose = "</article>";

export function articlePaletteHtml(palette) {
  const entries = [...palette];
  return entries.length
    ? '<style id="airi-code-palette" data-code-version="' +
        CODE_HTML_VERSION +
        '">' +
        entries.map(([rules, name]) => tokenRules(rules, name)).join("") +
        "</style>"
    : "";
}

export function paletteOf(html) {
  const palette = new Map();
  prepareCodeHtml(html, { palette, emitPalette: false });
  return [...palette.keys()];
}

/** One lowering for literals and semantic blocks. Preparation is local to the
 * same article flow context used by the conservative HTML5 page boundary. */
export function prepareWebFragment(html, palette) {
  const code = prepareCodeHtml(html, { palette, emitPalette: false, lockedPalette: true });
  return prepareBlockFolds(articleOpen + code + articleClose, { scope: "page" }).slice(
    articleOpen.length,
    -articleClose.length,
  );
}
