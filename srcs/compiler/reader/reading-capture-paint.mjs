/** Compare native overlap bytes without changing the accepted seam tolerance. */
export function readingPaintDifference(previous, next) {
  if (!previous || !next) return 0;
  if (previous.length !== next.length) return Infinity;
  let count = 0;
  for (let i = 0; i < previous.length; i++) if (Math.abs(previous[i] - next[i]) > 12) count++;
  return count;
}

/** Chromium may return an unpainted surface after a large virtual-window change.
 * Repaint the same geometry a bounded number of times; never accept a bad seam.
 */
export async function settleReadingPaint({ capture, previous, settle, attempts = 3 }) {
  const differences = [];
  let result;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await settle(attempt, differences.at(-1));
    result = await capture();
    const difference = readingPaintDifference(previous, result.rendered.first);
    differences.push(difference);
    if (!previous || difference / previous.length <= 0.001) return { ...result, matched: true, differences };
  }
  return { ...result, matched: false, differences };
}
/** Adjacent captures must compare the same document interval, including a
 * final strip shorter than the overlap. Coordinates are local to each PNG. */
export function readingStripOverlap({ height, before, after, overlap }) {
  if (
    !Number.isFinite(height) ||
    height <= 0 ||
    !Number.isFinite(overlap) ||
    overlap <= 0 ||
    ![before, after].every((value) => Number.isFinite(value) && value >= 0 && value <= overlap)
  )
    throw Error("invalid reading overlap geometry");
  const lookbehind = Math.min(overlap, before + height);
  return {
    first: before ? { top: 0, height: before + Math.min(overlap, height + after) } : null,
    last: after ? { top: before + height - lookbehind, height: lookbehind + after } : null,
  };
}
