/** Iterate DSL lines in their original UTF-16 coordinate space. Unlike a
 * source map, this cursor retains neither the full line list nor span table.
 * CRLF consumes two source units but is not part of a line's content. */
export function* dslSourceLines(body) {
  const source = String(body ?? "");
  let from = 0,
    line = 1;
  for (;;) {
    const separator = source.indexOf("\n", from),
      end = separator < 0 ? source.length : separator,
      to = end > from && source[end - 1] === "\r" ? end - 1 : end,
      raw = source.slice(from, to);
    yield {
      raw,
      line,
      span: { start: { line, column: 1, offset: from }, end: { line, column: raw.length + 1, offset: to } },
    };
    if (separator < 0) return;
    from = separator + 1;
    line++;
  }
}
