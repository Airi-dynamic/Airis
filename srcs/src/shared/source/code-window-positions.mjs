import { bytePosition, positionByte } from "./code-windows.mjs";

/** The immutable source is already delivered in bounded display windows. Keep
 * one position checkpoint per window rather than rescanning/splitting a whole
 * file for every hover, caret movement, hint or diagnostic. A future bounded
 * model uses exactly the same mapping for its own active window lease. */
export function createCodeWindowPositionBuilder() {
  const checkpoints = [];
  let base;
  let utf16 = 0,
    line = 1,
    column = 1,
    afterCR = false;
  const append = (window) => {
    base ??= window.start;
    let start = 0;
    if (base === 0 && !utf16 && window.text.startsWith("\uFEFF")) start = 1;
    else if (afterCR && window.text.startsWith("\n")) start = 1;
    checkpoints.push({
      byte: window.start - base + (start ? (window.text[0] === "\uFEFF" ? 3 : 1) : 0),
      utf16: utf16 + start,
      line,
      column,
    });
    const content = window.text.slice(start);
    let end = 0;
    for (const match of content.matchAll(/\r\n|\r|\n/gu)) {
      line++;
      column = 1;
      end = match.index + match[0].length;
    }
    column += content.length - end;
    utf16 += window.text.length;
    afterCR = window.text.endsWith("\r");
  };
  const finish = (text) => {
    const locate = (before, rows = checkpoints) => {
      let low = 0,
        high = rows.length;
      while (low + 1 < high) {
        const middle = Math.floor((low + high) / 2);
        if (before(rows[middle])) low = middle;
        else high = middle;
      }
      return low;
    };
    // Refine only touched windows. Warm cursor, hover and viewport conversion
    // then encodes at most one short interval, not another 32KiB per point.
    // Four windows cover the active lease without building a full line table.
    const windows = new Map();
    const refine = (index) => {
      let value = windows.get(index);
      if (value) {
        windows.delete(index);
        windows.set(index, value);
        return value;
      }
      const first = checkpoints[index],
        end = checkpoints[index + 1]?.utf16 ?? text.length,
        rows = [first];
      let at = first.utf16,
        byte = first.byte,
        line = first.line,
        column = first.column,
        next = at + 256;
      while (at < end) {
        const code = text.codePointAt(at),
          width = code > 0xffff ? 2 : 1;
        if (code === 13 || code === 10) {
          const pair = code === 13 && at + 1 < end && text.charCodeAt(at + 1) === 10;
          at += pair ? 2 : 1;
          byte += pair ? 2 : 1;
          line++;
          column = 1;
        } else {
          at += width;
          column += width;
          byte += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
        }
        if (at >= next && at < end) {
          rows.push({ byte, utf16: at, line, column });
          next = at + 256;
        }
      }
      value = { rows, end };
      windows.set(index, value);
      if (windows.size > 4) windows.delete(windows.keys().next().value);
      return value;
    };
    const part = ({ rows, end }, index) => {
      const checkpoint = rows[index];
      // An internal window can itself begin with U+FEFF. The sentinel prevents
      // TextDecoder/Monaco's leading-BOM convention from swallowing that content.
      return "_" + text.slice(checkpoint.utf16, rows[index + 1]?.utf16 ?? end);
    };
    const position = (offset) => {
      if (offset < checkpoints[0].byte) return bytePosition(text.slice(0, 1), offset);
      const before = (checkpoint) => checkpoint.byte <= offset,
        window = refine(locate(before)),
        index = locate(before, window.rows),
        checkpoint = window.rows[index];
      const local = bytePosition(part(window, index), offset - checkpoint.byte + 1);
      return {
        lineNumber: checkpoint.line + local.lineNumber - 1,
        column: local.lineNumber === 1 ? checkpoint.column + local.column - 2 : local.column,
      };
    };
    position.byteOffset = (point) => {
      const before = (checkpoint) =>
          checkpoint.line < point.lineNumber ||
          (checkpoint.line === point.lineNumber && checkpoint.column <= point.column),
        window = refine(locate(before)),
        index = locate(before, window.rows),
        checkpoint = window.rows[index],
        localLine = point.lineNumber - checkpoint.line + 1;
      return (
        checkpoint.byte +
        positionByte(part(window, index), {
          lineNumber: localLine,
          column: localLine === 1 ? point.column - checkpoint.column + 2 : point.column,
        }) -
        1
      );
    };
    return position;
  };
  return { append, finish };
}

export function createCodeWindowPositions(windows, text) {
  const builder = createCodeWindowPositionBuilder();
  for (const window of windows) builder.append(window);
  return builder.finish(text);
}
