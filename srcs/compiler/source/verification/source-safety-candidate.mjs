/** Location recovery only, never source admission. A placeholder can identify
 * an existing owner; the frozen reader must independently validate its policy. */
export function candidateSafetyProjection(original, displayed) {
  // No trailing-space assumption: literals commonly end directly at a quote.
  const patterns = String(displayed)
    .split("\n")
    .flatMap((row) =>
      [...row.matchAll(/\[REDACTED\]\.*|(?<=["'])\*{3,9}(?=["'])/gu)].map((match) => ({
        marker: match[0],
        prefix: row.slice(0, match.index),
        start: match.index,
        end: match.index + match[0].length,
        suffix: row.slice(match.index + match[0].length),
      })),
    );
  if (!patterns.length) return original;
  return original
    .split("\n")
    .map((row) => {
      for (const mask of patterns) {
        if (row.length < mask.end || row.slice(0, mask.start) !== mask.prefix) continue;
        const tail = row.slice(mask.end).trimEnd();
        if (mask.suffix.trimEnd() !== tail && !mask.suffix.trimEnd().startsWith(tail)) continue;
        row = row.slice(0, mask.start) + mask.marker + row.slice(mask.end);
      }
      return row;
    })
    .join("\n");
}
