/** Portable, filesystem-free pruning. CSS slots/shared sheets bypass this path.
 * Include original article text (before shard encoding), shell and runtime text,
 * so collapsed content and later UI states retain their glyphs offline. */
export function subsetInlineReaderFonts(css, texts) {
  if (!css.includes("data:font/woff2;base64,")) return css;
  const points = new Set();
  for (const text of texts) {
    // Bundled runtimes and payloads are mostly ASCII. Do not visit millions
    // of repeated base64/source characters to collect the same Latin range.
    if (/[\x00-\x7f]/u.test(text ?? "")) for (let i = 0; i < 128; i++) points.add(i);
    for (const match of (text ?? "").matchAll(/[^\x00-\x7f]/gu)) points.add(match[0].codePointAt(0));
    for (const match of (text ?? "").matchAll(/&#(x[\da-f]+|\d+);/giu)) {
      const hex = match[1][0].toLowerCase() === "x";
      points.add(parseInt(match[1].slice(hex ? 1 : 0), hex ? 16 : 10));
    }
  }
  const ordered = [...points].sort((a, b) => a - b);
  function intersects(start, end) {
    let lo = 0,
      hi = ordered.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (ordered[mid] < start) lo = mid + 1;
      else hi = mid;
    }
    return lo < ordered.length && ordered[lo] <= end;
  }
  return css.replace(/@font-face\s*\{[^}]*\}/gu, (face) => {
    if (!/Reader Noto Sans SC/.test(face) || !face.includes("data:font/woff2;base64,")) return face;
    const range = /unicode-range\s*:\s*([^;}]+)/iu.exec(face)?.[1];
    if (!range) return face;
    for (const item of range.split(",")) {
      const match = /^\s*U\+([\da-f?]+)(?:-([\da-f]+))?\s*$/iu.exec(item);
      if (!match) return face; // Unknown range grammar must not drop glyphs.
      const start = parseInt(match[1].replaceAll("?", "0"), 16);
      const end = parseInt(match[2] ?? match[1].replaceAll("?", "f"), 16);
      if (intersects(start, end)) return face;
    }
    return "";
  });
}
