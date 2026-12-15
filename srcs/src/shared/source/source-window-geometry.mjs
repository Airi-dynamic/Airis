import { bytePosition, positionByte } from "./code-windows.mjs";

export const SOURCE_POSITION_ABI = "airi-source-position/1";

/** A source window carries its logical position, including the CRLF/BOM state
 * inherited from its predecessor. No line table or preceding source is needed
 * to seek inside it, even when a line spans arbitrarily many windows. */
export function sourceWindowGeometry(text, prior = {}) {
  let lineNumber = prior.lineNumber ?? 1,
    column = prior.column ?? 1;
  const skipUnits =
      (!prior.started && text.startsWith("\uFEFF")) || (prior.afterCR && text.startsWith("\n")) ? 1 : 0,
    skipBytes = skipUnits ? (text[0] === "\uFEFF" ? 3 : 1) : 0,
    geometry = { abi: SOURCE_POSITION_ABI, lineNumber, column, skipUnits, skipBytes };
  let end = skipUnits;
  const breaks = /\r\n|\r|\n/gu;
  breaks.lastIndex = skipUnits;
  for (let match; (match = breaks.exec(text));) {
    lineNumber++;
    column = 1;
    end = match.index + match[0].length;
  }
  column += text.length - end;
  return {
    geometry,
    next: {
      lineNumber,
      column,
      afterCR: text.endsWith("\r"),
      started: true,
      windows: (prior.windows ?? 0) + 1,
    },
  };
}

/** A delivery window's contribution to the file's largest UTF-16 column.
 * It consumes an established origin; summary changes do not alter window
 * positions, code tokens, or the bytes from which they were authenticated. */
export function sourceWindowMaxColumn(text, geometry) {
  let column = geometry.column,
    end = geometry.skipUnits,
    maximum = column;
  const breaks = /\r\n|\r|\n/gu;
  breaks.lastIndex = end;
  for (let match; (match = breaks.exec(text));) {
    maximum = Math.max(maximum, column + match.index - end);
    column = 1;
    end = match.index + match[0].length;
  }
  return Math.max(maximum, column + text.length - end);
}

/** LF=1, CRLF=2, bare CR=4. An unfinished trailing CR is classified by
 * the next window (or at EOF), so a split CRLF contributes only its own bit. */
export function sourceWindowNewlines(text, afterCR = false, final = true) {
  let kinds = 0;
  const breaks = /\r\n|\r|\n/gu;
  if (afterCR) {
    if (text.startsWith("\n")) {
      kinds |= 2;
      breaks.lastIndex = 1;
    } else kinds |= 4;
  }
  for (let match; (match = breaks.exec(text));) {
    if (match[0].length === 2) kinds |= 2;
    else if (match[0] === "\n") kinds |= 1;
    else if (final || match.index + 1 < text.length) kinds |= 4;
  }
  return kinds;
}

/** A projected model may start with the LF half of a cross-window CRLF.
 * Its empty leading row belongs to the preceding file row. Token columns
 * include a file BOM only when it was consumed before this window. */
export function sourceWindowDisplayOrigin(window, fileBOM = false) {
  const geometry = window.geometry,
    afterCR = geometry.skipUnits && window.text.startsWith("\n");
  return {
    line: geometry.lineNumber - (afterCR ? 1 : 0),
    column: afterCR
      ? 0
      : geometry.column - 1 + (window.start > 0 && fileBOM && geometry.lineNumber === 1 ? 1 : 0),
  };
}

export const sourcePositionBefore = (left, right) =>
  left.lineNumber < right.lineNumber || (left.lineNumber === right.lineNumber && left.column <= right.column);

export function sourceWindowPoint(window, offset) {
  const geometry = window.geometry;
  if (geometry?.abi !== SOURCE_POSITION_ABI) throw Error("Missing source position directory");
  if (offset === window.start && geometry.skipBytes)
    return { lineNumber: geometry.lineNumber, column: geometry.column };
  const local = bytePosition(
    "_" + window.text.slice(geometry.skipUnits),
    offset - window.start - geometry.skipBytes + 1,
  );
  return {
    lineNumber: geometry.lineNumber + local.lineNumber - 1,
    column: local.lineNumber === 1 ? geometry.column + local.column - 2 : local.column,
  };
}

export function sourceWindowOffset(window, point) {
  const geometry = window.geometry;
  if (geometry?.abi !== SOURCE_POSITION_ABI) throw Error("Missing source position directory");
  const localLine = point.lineNumber - geometry.lineNumber + 1;
  return (
    window.start +
    geometry.skipBytes +
    positionByte("_" + window.text.slice(geometry.skipUnits), {
      lineNumber: localLine,
      column: localLine === 1 ? point.column - geometry.column + 2 : point.column,
      ...(point.affinity === "before" ? { affinity: "before" } : {}),
      ...(point.clamp === "line" ? { clamp: "line" } : {}),
    }) -
    1
  );
}
