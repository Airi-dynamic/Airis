/**
 * Positions are 1-based DSL-body lines/columns and 0-based UTF-16 offsets,
 * matching Markdown/JavaScript positions. Source-file byte coordinates are
 * resolved by the compiler's source mapper, not inferred from these offsets.
 */
export function createDslSourceMap(body) {
  const text = String(body ?? "");
  const lines = text.split("\n");
  let offset = 0;
  const spans = lines.map((raw, index) => {
    const contentLength = raw.endsWith("\r") ? raw.length - 1 : raw.length;
    const span = {
      start: { line: index + 1, column: 1, offset },
      end: { line: index + 1, column: contentLength + 1, offset: offset + contentLength },
    };
    offset += raw.length + 1;
    return span;
  });
  return {
    span: { start: spans[0].start, end: spans.at(-1).end },
    lineSpan: (index) => spans[index],
  };
}
