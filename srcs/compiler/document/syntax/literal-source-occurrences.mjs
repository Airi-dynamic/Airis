/** Literal provenance follows the same accepted HTML through presentation and
 * source placement. Temporary comments sit at authored node boundaries; they
 * are removed before any HTML is published or parsed as the logical shell. */
export function mapLiteralSourceOccurrences(part, transform) {
  const source = part.sourceOccurrences;
  if (!source?.ranges.length) return { ...part, text: transform(part.text) };
  let from = 0;
  const input = [];
  for (const [index, range] of source.ranges.entries()) {
    input.push(
      part.text.slice(from, range.from),
      `<!--airi-literal-start:${index}-->`,
      part.text.slice(range.from, range.to),
      `<!--airi-literal-end:${index}-->`,
    );
    from = range.to;
  }
  input.push(part.text.slice(from));
  const mapped = transform(input.join("")),
    output = [],
    ranges = [];
  let cursor = 0,
    length = 0,
    opened;
  for (const match of mapped.matchAll(/<!--airi-literal-(start|end):(\d+)-->/gu)) {
    const text = mapped.slice(cursor, match.index);
    output.push(text);
    length += text.length;
    const index = Number(match[2]);
    if (match[1] === "start") opened = { index, from: length };
    else {
      if (opened?.index !== index || !source.ranges[index])
        throw Error("Literal source boundary changed during Web placement");
      if (opened.from < length) ranges.push({ ...source.ranges[index], from: opened.from, to: length });
      opened = undefined;
    }
    cursor = match.index + match[0].length;
  }
  if (opened || ranges.length !== source.ranges.length)
    throw Error("Literal source boundary lost during Web placement");
  output.push(mapped.slice(cursor));
  return { ...part, text: output.join(""), sourceOccurrences: { version: 1, ranges } };
}

export function literalSourceOccurrencesValid(part) {
  if (part.sourceOccurrences === undefined) return true;
  const source = part.sourceOccurrences;
  if (source?.version !== 1 || !Array.isArray(source.ranges)) return false;
  let previous = 0;
  for (const range of source.ranges) {
    if (
      !Number.isSafeInteger(range.from) ||
      !Number.isSafeInteger(range.to) ||
      range.from < previous ||
      range.to <= range.from ||
      range.to > part.text.length ||
      !Number.isSafeInteger(range.offset) ||
      range.offset < 0 ||
      typeof range.occurrence !== "string" ||
      !range.occurrence
    )
      return false;
    previous = range.to;
  }
  return true;
}
