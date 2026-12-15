/** DOM Range endpoints collapse when a renderer reparents an ancestor.
 * Keep the original text coordinates through presentation-only handoffs;
 * changed or replaced text requires a fresh corpus locator, never a guess. */
type Anchor = {
  start: Node;
  end: Node;
  startOffset: number;
  endOffset: number;
  startText: string | null;
  endText: string | null;
  text: string;
};
const anchors = new WeakMap<Range, Anchor>();
export function rememberSearchRange(range: Range): void {
  if (anchors.has(range)) return;
  anchors.set(range, {
    start: range.startContainer,
    end: range.endContainer,
    startOffset: range.startOffset,
    endOffset: range.endOffset,
    startText: range.startContainer.nodeValue,
    endText: range.endContainer.nodeValue,
    text: range.toString(),
  });
}
export function restoreSearchRange(range: Range): boolean {
  rememberSearchRange(range);
  const anchor = anchors.get(range)!;
  if (
    !anchor.start.isConnected ||
    !anchor.end.isConnected ||
    anchor.start.nodeValue !== anchor.startText ||
    anchor.end.nodeValue !== anchor.endText
  )
    return false;
  if (
    range.startContainer === anchor.start &&
    range.endContainer === anchor.end &&
    range.startOffset === anchor.startOffset &&
    range.endOffset === anchor.endOffset
  )
    return range.toString() === anchor.text;
  try {
    const restored = document.createRange();
    restored.setStart(anchor.start, anchor.startOffset);
    restored.setEnd(anchor.end, anchor.endOffset);
    if (restored.toString() !== anchor.text) return false;
    range.setStart(anchor.start, anchor.startOffset);
    range.setEnd(anchor.end, anchor.endOffset);
    return true;
  } catch {
    return false;
  }
}
