/** Resolve the actual painted DOM caret, including clicks whose target is CODE
 * rather than a token span. Never silently query the first line on failure. */
export function coldCodePosition(document, code, event) {
  const range = document.caretRangeFromPoint?.(event.clientX, event.clientY);
  const caret = range
    ? { node: range.startContainer, offset: range.startOffset }
    : document.caretPositionFromPoint?.(event.clientX, event.clientY);
  const node = caret?.node ?? caret?.offsetNode;
  const offset = caret?.offset;
  const element = node?.nodeType === 1 ? node : node?.parentElement;
  const line = element?.closest?.(".line");
  const lines = [...code.children].filter((node) => node.matches?.(".line"));
  const index = lines.indexOf(line);
  if (index < 0 || !line.contains(node) || !Number.isSafeInteger(offset) || offset < 0) return null;
  const prefix = document.createRange();
  prefix.selectNodeContents(line);
  try {
    prefix.setEnd(node, offset);
  } catch {
    return null;
  }
  // DOM text offsets and Monaco columns are both UTF-16, not UTF-8 bytes.
  return { line: index, column: prefix.toString().length + 1 };
}
