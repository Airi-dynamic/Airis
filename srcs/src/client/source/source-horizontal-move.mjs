import { nextCharLength, prevCharLength } from "monaco-editor/base/common/strings.js";
import { createReaderTaskBudget } from "../virtual/cooperative-yield.ts";

/** Only boundary movements need asynchronous source access. Interior moves
 * retain the native editor's fast path, including its current model state. */
export function sourceHorizontalLeavesWindow(lease, offset, right) {
  if (offset < lease.start || offset > lease.end) return true;
  const point = lease.positions(offset - lease.start);
  if (
    right
      ? lease.end === lease.bytes || point.lineNumber !== lease.model.getLineCount()
      : lease.start === 0 || point.lineNumber !== 1
  )
    return false;
  const text = lease.model.getLineContent(point.lineNumber),
    column = point.column - 1;
  return right
    ? column + nextCharLength(text, column) >= text.length
    : column - prevCharLength(text, column) <= 0;
}

/** Match pinned Monaco 0.56's pairwise grapheme boundary recognizer without
 * assembling the logical line or even a potentially enormous single cluster.
 * A source window and two code points are the working text at each step. */
export async function sourceHorizontalStep(source, offset, right, signal) {
  const origin = await source.read({ offset }),
    limit = origin.bytes,
    decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }),
    budget = createReaderTaskBudget(signal),
    byte = async (at) => {
      const part = await source.read({ offset: at });
      return source.utf8(part)[at - part.start];
    },
    fileStart = async () => {
      const part = await source.read({ offset: 0 });
      return part.start === 0 && part.text.startsWith("\uFEFF") ? 3 : 0;
    },
    take = async (at) => {
      if (right ? at >= limit : at <= 0) return null;
      let first = right ? at : at - 1;
      if (!right) while (((await byte(first)) & 0xc0) === 0x80) first--;
      const part = await source.read({ offset: first }),
        bytes = source.utf8(part),
        code = bytes[first - part.start],
        width = code < 0x80 ? 1 : code < 0xe0 ? 2 : code < 0xf0 ? 3 : 4,
        end = first + width;
      return { first, end, text: decoder.decode(bytes.subarray(first - part.start, end - part.start)) };
    };
  const minimum = offset <= 3 ? await fileStart() : 0;
  let position = Math.max(offset, minimum);
  if (!right && position <= minimum) return 0;
  let current = await take(position);
  if (!current) return offset;
  position = right ? current.end : current.first;
  for (;;) {
    signal.throwIfAborted();
    const next = await take(position);
    if (!next) break;
    const first = right ? current.text : next.text,
      second = right ? next.text : current.text;
    if (nextCharLength(first + second, 0) === first.length) break;
    current = next;
    position = right ? next.end : next.first;
    const pending = budget();
    if (pending) await pending;
  }
  // Byte zero and the byte after a real file BOM address the same visible
  // first caret. A content FEFF in a later window is never normalized away.
  return position === 3 && (await fileStart()) ? 0 : position;
}
