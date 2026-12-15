/** Prepare the finite control panel's real text before the first native map
 * observation. Opening settings must not be the first demand for an otherwise
 * unused UI subset and retire an already prepared book. This is optional font
 * warming, not a glyph-coverage or cache-reuse certificate. */
export function warmReaderPanelFonts(panel: HTMLElement): void {
  if (!document.fonts) return;
  const groups = new Map<string, string[]>(),
    walker = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const text = walker.currentNode.textContent?.trim(),
      parent = walker.currentNode.parentElement;
    if (!text || !parent || parent.closest("script,style,template")) continue;
    const style = getComputedStyle(parent),
      font = style.font || `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`,
      words = groups.get(font) ?? [];
    words.push(text);
    groups.set(font, words);
  }
  for (const [font, words] of groups)
    void document.fonts.load(font, [...new Set(words.join(""))].join("")).catch(() => {
      // The panel still uses normal native selection/fallback when opened.
    });
}
