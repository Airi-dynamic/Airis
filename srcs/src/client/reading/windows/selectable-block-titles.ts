/** Selecting a disclosure heading should copy its text without folding the block. */
export function initSelectableBlockTitles(contentWrap: HTMLElement): void {
  let pressedAt: { summary: HTMLElement; x: number; y: number } | null = null;
  const headingFor = (target: EventTarget | null): HTMLElement | null =>
    target instanceof Element
      ? target.closest<HTMLElement>("summary.reader-block-toggle, .custom-block summary.cb-head")
      : null;
  contentWrap.addEventListener("pointerdown", (event) => {
    const summary = headingFor(event.target);
    pressedAt = summary ? { summary, x: event.clientX, y: event.clientY } : null;
  });
  contentWrap.addEventListener(
    "click",
    (event) => {
      const summary = headingFor(event.target);
      const start = pressedAt;
      const drag =
        event.detail !== 0 &&
        start !== null &&
        summary === start.summary &&
        Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4;
      pressedAt = null;
      if (!drag || !summary || !contentWrap.contains(summary)) return;
      const selection = window.getSelection();
      if (
        !selection ||
        selection.isCollapsed ||
        !selection.rangeCount ||
        !selection.anchorNode ||
        !selection.focusNode ||
        !summary.contains(selection.anchorNode) ||
        !summary.contains(selection.focusNode)
      )
        return;
      event.preventDefault();
    },
    true,
  );
}
