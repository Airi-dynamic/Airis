/** Labels belong to declared divisions, independent of the coordinate's unit.
 * An exterior edge has one label; an interior division has both neighbours. */
export function indexedBoundaries(ranges) {
  if (!ranges.length) return [];
  return [
    { before: null, after: String(ranges[0].first) },
    ...ranges.slice(1).map((range, at) => ({
      before: String(ranges[at].last),
      after: String(range.first),
    })),
    { before: String(ranges.at(-1).last), after: null },
  ];
}
