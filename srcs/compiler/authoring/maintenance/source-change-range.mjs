/** Exact one-interval difference in UTF-16 coordinates. Unknown file-save
 * edits still require comparing the unchanged text; bounded string equality
 * lets the runtime compare that text without a JavaScript visit per code unit.
 * Do not normalize Unicode or line endings here: syntax owns safe boundaries. */
export function sourceChangeRange(before, after, onWork) {
  const width = 16384,
    limit = Math.min(before.length, after.length);
  let start = 0,
    a = before.length,
    b = after.length,
    blocks = 0,
    scalars = 0;
  while (start + width <= limit) {
    blocks++;
    if (before.slice(start, start + width) !== after.slice(start, start + width)) break;
    start += width;
  }
  while (start < limit) {
    scalars++;
    if (before.charCodeAt(start) !== after.charCodeAt(start)) break;
    start++;
  }
  while (a - start >= width && b - start >= width) {
    blocks++;
    if (before.slice(a - width, a) !== after.slice(b - width, b)) break;
    a -= width;
    b -= width;
  }
  while (a > start && b > start) {
    scalars++;
    if (before.charCodeAt(a - 1) !== after.charCodeAt(b - 1)) break;
    a--;
    b--;
  }
  onWork?.({
    comparedCodeUnits: start + before.length - a,
    changeRangeBlockComparisons: blocks,
    changeRangeScalarComparisons: scalars,
  });
  return { start, oldEnd: a, newEnd: b };
}
