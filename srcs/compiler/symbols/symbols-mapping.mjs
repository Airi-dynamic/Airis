/** Build once per file. Each lookup encodes at most 256 UTF-16 units, not a full source prefix. */
export class SourcePositions {
  constructor(text) {
    this.text = text;
    this.lines = [0];
    this.checkpoints = [[0, 0]];
    let index = 0,
      bytes = 0,
      checkpoint = 0,
      afterCR = false;
    for (const point of text) {
      const code = point.codePointAt(0);
      if (code >= 0xd800 && code <= 0xdfff) throw Error("source contains an unpaired surrogate");
      index += point.length;
      bytes += Buffer.byteLength(point);
      if (point === "\n" && afterCR) this.lines[this.lines.length - 1] = index;
      else if (point === "\r" || point === "\n") this.lines.push(index);
      afterCR = point === "\r";
      if (index - checkpoint >= 256) {
        this.checkpoints.push([index, bytes]);
        checkpoint = index;
      }
    }
  }
  offset(line, character) {
    if (!Number.isSafeInteger(line) || !Number.isSafeInteger(character) || line < 0 || character < 0)
      throw Error("invalid UTF-16 position");
    if (line >= this.lines.length) throw Error("line outside source");
    const start = this.lines[line],
      text = this.text;
    let end = line + 1 < this.lines.length ? this.lines[line + 1] - 1 : text.length;
    if (end > start && text[end - 1] === "\r" && text[end] === "\n") end--;
    const at = start + character;
    if (at > end) throw Error("column outside source");
    if (at > start && /[\uD800-\uDBFF]/u.test(text[at - 1]) && /[\uDC00-\uDFFF]/u.test(text[at] ?? ""))
      throw Error("position splits a surrogate pair");
    let low = 0,
      high = this.checkpoints.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.checkpoints[mid][0] <= at) low = mid + 1;
      else high = mid;
    }
    const [index, bytes] = this.checkpoints[low - 1];
    return bytes + Buffer.byteLength(text.slice(index, at));
  }
}

export function sourceOffset(mapping, displayOffset) {
  if (!Number.isSafeInteger(displayOffset) || displayOffset < 0) throw Error("invalid display offset");
  let low = 0,
    high = mapping.segments.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (mapping.segments[mid].display[1] <= displayOffset) low = mid + 1;
    else high = mid;
  }
  const segment = mapping.segments[low];
  return segment && displayOffset >= segment.display[0]
    ? segment.source[0] + displayOffset - segment.display[0]
    : null;
}
