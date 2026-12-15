import { sourceWindowPoint } from "../../shared/source/source-window-geometry.mjs";
import { createReaderTaskBudget } from "../virtual/cooperative-yield.ts";

async function selectionScope(read, file, start, end, signal, point, utf8) {
  const first = await read({ offset: start }),
    last = await read({ offset: end }),
    from = point(first, start),
    to = point(last, end);
  if (from.lineNumber === to.lineNumber) return [start, end];
  const begin = await read({ position: { lineNumber: from.lineNumber, column: 1 } }),
    finalLine = to.lineNumber - (to.column === 1 ? 1 : 0),
    finish = await sourceLineRange(read, file, finalLine, signal, utf8);
  return [begin.offset, finish.end];
}

/** Find results already have source order. Normalize and union their scopes
 * with one pending range instead of materializing all selected occurrences. */
export async function* sourceSelectionScopeRows(read, file, ranges, signal, point, utf8, progress) {
  const budget = createReaderTaskBudget(signal);
  let previous;
  for await (const [start, end] of ranges) {
    signal.throwIfAborted();
    const scope = await selectionScope(read, file, start, end, signal, point, utf8);
    if (previous && scope[0] < previous[1]) previous[1] = Math.max(previous[1], scope[1]);
    else {
      if (previous) yield previous;
      previous = scope;
    }
    const pending = budget();
    if (pending) {
      await pending;
      await progress?.();
    }
  }
  if (previous) yield previous;
}

/** Read actual line boundaries through the existing authenticated position
 * index. Source newlines are excluded just as Monaco's line max column is. */
export async function sourceLineRange(
  read,
  file,
  line,
  signal,
  utf8 = (part) => new TextEncoder().encode(part.text),
) {
  signal.throwIfAborted();
  const first = await read({ position: { lineNumber: line, column: 1 } });
  const after =
    line < file.sourceGeometry.lines
      ? (await read({ position: { lineNumber: line + 1, column: 1 } })).offset
      : file.bytes;
  let end = after;
  const byte = async (offset) => {
    const part = await read({ offset });
    signal.throwIfAborted();
    return utf8(part)[offset - part.start];
  };
  if (end > first.offset && (await byte(end - 1)) === 10) end--;
  if (end > first.offset && (await byte(end - 1)) === 13) end--;
  signal.throwIfAborted();
  return { start: first.offset, end, after };
}

/** Native unwrapped Home toggles between the first non-space/tab and column
 * one. End addresses the actual line end, including a line spanning windows. */
export async function sourceLineEdge(source, file, offset, atEnd, signal) {
  const origin = await source.read({ offset }),
    line = source.point(origin, offset).lineNumber,
    bounds = await sourceLineRange(source.read, file, line, signal, source.utf8);
  if (atEnd) return bounds.end;
  let first = bounds.start,
    position = first;
  const budget = createReaderTaskBudget(signal);
  while (position < bounds.end) {
    const part = await source.read({ offset: position }),
      bytes = source.utf8(part),
      end = Math.min(part.end, bounds.end);
    if (position === 0 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) first = position = 3;
    while (position < end) {
      const code = bytes[position - part.start];
      if (code !== 32 && code !== 9) return offset === position ? first : position;
      position++;
    }
    const pending = budget();
    if (pending) await pending;
  }
  return first;
}

/** A cross-window selection is a logical range, not the clipped native
 * projection. Expand multi-line scopes using native Find's whole-row rules. */
export async function sourceSelectionScopes(
  read,
  file,
  ranges,
  signal,
  point = sourceWindowPoint,
  utf8,
  progress,
) {
  const scopes = [],
    budget = createReaderTaskBudget(signal);
  for (const [start, end] of ranges) {
    signal.throwIfAborted();
    scopes.push(await selectionScope(read, file, start, end, signal, point, utf8));
    const pending = budget();
    if (pending) {
      await pending;
      await progress?.();
    }
  }
  scopes.sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  let count = 0;
  for (const scope of scopes) {
    const previous = scopes[count - 1];
    if (previous && scope[0] < previous[1]) previous[1] = Math.max(previous[1], scope[1]);
    else scopes[count++] = scope;
  }
  scopes.length = count;
  return scopes;
}
