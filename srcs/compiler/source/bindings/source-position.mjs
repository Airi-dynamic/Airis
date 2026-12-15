/** mdast uses UTF-16 offsets and one-based lines/columns. A syntax unit keeps
 * its original points; moving it does not require walking its descendants. */
export const relativePoint = (point, origin) => ({
  line: point.line - origin.line + 1,
  column: point.line === origin.line ? point.column - origin.column + 1 : point.column,
  offset: point.offset - origin.offset,
});

export const absolutePoint = (point, origin) => ({
  line: point.line + origin.line - 1,
  column: point.line === 1 ? point.column + origin.column - 1 : point.column,
  offset: point.offset + origin.offset,
});

export const samePoint = (a, b) => a.line === b.line && a.column === b.column && a.offset === b.offset;

/** Points at/after a replaced block. Unlike a byte delta, this also handles
 * inserted lines, CRLF and a last block with no trailing line ending. */
export const pointAfterReplacement = (point, before, after) => ({
  line: point.line + after.line - before.line,
  column: point.line === before.line ? point.column + after.column - before.column : point.column,
  offset: point.offset + after.offset - before.offset,
});

/** Materialization is an explicit, measured boundary. Plain objects remain
 * compatible with structuredClone, JSON and mutable remark consumers. */
export function mapSyntaxPositions(node, map, counters, mode) {
  counters.positionNodesVisited++;
  counters[mode]++;
  const copy = { ...node };
  if (node.position) copy.position = { start: map(node.position.start), end: map(node.position.end) };
  if (node.children)
    copy.children = node.children.map((child) => mapSyntaxPositions(child, map, counters, mode));
  return copy;
}
