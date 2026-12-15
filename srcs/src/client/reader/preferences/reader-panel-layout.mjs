/** Resize once after a panel mutation, preserving only a previously visible
 * caret. Never snap a reader back to an offscreen caret after manual scrolling.
 * No timer/listener/model lease is created. */
export function mutateReaderPanelLayout(editor, mutate) {
  const position = editor.getPosition();
  const before = position && editor.getScrolledVisiblePosition(position);
  const layout = editor.getLayoutInfo();
  const visible = (point, size) =>
    point &&
    point.top >= 0 &&
    point.top + point.height <= size.height - (size.horizontalScrollbarHeight ?? 0) &&
    point.left >= (size.contentLeft ?? 0) &&
    point.left < (size.contentLeft ?? 0) + (size.contentWidth ?? size.width);
  const retained = Boolean(visible(before, layout));
  mutate();
  editor.layout();
  if (retained && !visible(editor.getScrolledVisiblePosition(position), editor.getLayoutInfo()))
    editor.revealPosition(position, 1); // Monaco ScrollType.Immediate, no layout animation.
}
