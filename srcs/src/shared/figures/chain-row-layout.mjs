/** A wide indivisible step owns a wide row, never truncates the remaining path.
 * The viewport, not omitted nodes, handles intrinsic horizontal overflow. */
/** @returns {Array<[number, number, number]>} */
export function chooseChainRows(path, widths, linkGaps, available, penalties) {
  if (
    !Number.isFinite(available) ||
    available <= 0 ||
    widths.length !== path.steps.length ||
    widths.some((width) => !Number.isFinite(width) || width < 0) ||
    linkGaps.some((width) => !Number.isFinite(width) || width < 0) ||
    linkGaps.length !== Math.max(0, widths.length - 1)
  )
    throw Error("invalid chain row measurements");
  const positions = new Map(path.steps.map((step, index) => [step.id, index])),
    forced = new Set(path.breakAfter.map((id) => positions.get(id) ?? -1)),
    n = widths.length,
    spansAtBreak = Array(n).fill(0),
    choices = Array(n + 1);
  for (const span of path.spans) {
    spansAtBreak[span.startIndex]++;
    spansAtBreak[span.endIndex]--;
  }
  for (let index = 1; index < n; index++) spansAtBreak[index] += spansAtBreak[index - 1];
  choices[n] = { count: 0, penalty: 0 };
  // Each position owns one next-row choice, rather than a copied suffix of
  // every later row. The backward pass preserves the original candidate order,
  // row-count priority and penalty tolerance without recursive stack growth.
  for (let start = n - 1; start >= 0; start--) {
    let best = null,
      width = 0;
    for (let end = start; end < n; end++) {
      if (end > start && forced.has(end - 1)) break;
      // Keep the original left-to-right floating-point addition order.
      if (end > start) width += linkGaps[end - 1];
      width += widths[end];
      if (width > available + 0.5 && end > start) break;
      if (width > available + 0.5 && end === start) continue;
      const tail = choices[end + 1],
        splitSpan = end < n - 1 ? spansAtBreak[end] : 0;
      const lonely = end === start && n > 2 ? penalties.lonely : 0,
        unused = Math.max(0, available - width);
      const candidate = {
        end,
        width,
        count: tail.count + 1,
        penalty:
          tail.penalty +
          splitSpan * penalties.splitSpan +
          lonely +
          (unused * unused) / penalties.unusedDivisor,
      };
      if (
        !best ||
        candidate.count < best.count ||
        (candidate.count === best.count && candidate.penalty < best.penalty - 0.001)
      )
        best = candidate;
      if (forced.has(end)) break;
    }
    if (!best) {
      const tail = choices[start + 1];
      best = { end: start, width: widths[start], count: tail.count + 1, penalty: tail.penalty + 1e9 };
    }
    choices[start] = best;
  }
  const rows = [];
  for (let start = 0; start < n;) {
    const row = choices[start];
    rows.push([start, row.end, row.width]);
    start = row.end + 1;
  }
  return rows;
}
