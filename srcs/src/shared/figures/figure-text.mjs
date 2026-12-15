import { textWidth, iterateWrappedText, iterateGraphemes } from "../text-width.mjs";

export function figureTextWidth(scene, text, small = false) {
  const fontSize = scene.fontSize * (small ? 0.82 : 1);
  return scene.measureText ? scene.measureText(String(text), small) : textWidth(text) * fontSize * 0.56;
}

export function* iterateFigureTextLines(scene, text, width, small = false) {
  const limit = Math.max(1, width || scene.width - 40);
  const source = String(text);
  let from = 0;
  for (;;) {
    const next = source.indexOf("\n", from),
      paragraph = source.slice(from, next < 0 ? source.length : next);
    if (!scene.measureText)
      yield* iterateWrappedText(paragraph, limit / (scene.fontSize * (small ? 0.82 : 1) * 0.56));
    else {
      let line = "";
      for (const segment of iterateGraphemes(paragraph)) {
        if (line && figureTextWidth(scene, line + segment, small) > limit) {
          yield line.trimEnd();
          line = segment.trimStart();
        } else line += segment;
      }
      yield line;
    }
    if (next < 0) break;
    from = next + 1;
  }
}

export function figureTextLines(scene, text, width, small = false) {
  return Array.from(iterateFigureTextLines(scene, text, width, small));
}

/** Sizing needs the same complete wrapping, without retaining every line. */
export function figureTextLineCount(scene, text, width, small = false) {
  let count = 0;
  for (const _line of iterateFigureTextLines(scene, text, width, small)) count++;
  return count;
}
