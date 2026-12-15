import { bytePosition, positionByte } from "../../shared/source/code-windows.mjs";

const ABI = "airi-source-view/1";
export const isSourceViewState = (state) => state?.abi === ABI;
const viewOf = (lease) => lease.view ?? lease;
const coordinates = (lease) => {
  const view = viewOf(lease),
    positions = lease.positions ?? lease.binding?.positions;
  return {
    point: (offset) =>
      positions ? positions(offset - view.start) : bytePosition(view.text, offset - view.start),
    offset: (point) => view.start + (positions?.byteOffset(point) ?? positionByte(view.text, point)),
  };
};

export function sourceViewCovers(lease, state) {
  const view = viewOf(lease);
  return [
    state.anchor,
    ...(state.horizontalAnchor === undefined ? [] : [state.horizontalAnchor]),
    ...[...(state.selections ?? []), ...(state.markers ?? [])].flatMap((range) => [range.start, range.end]),
  ].every((offset) => offset >= view.start && offset <= view.end);
}

export function sourceViewRange(lease, range) {
  const { point } = coordinates(lease),
    start = point(range.start),
    end = point(range.end);
  return {
    startLineNumber: start.lineNumber,
    startColumn: start.column,
    endLineNumber: end.lineNumber,
    endColumn: end.column,
  };
}

/** Reading and selection addresses belong to the immutable source, not the
 * current Monaco model. Their endpoints and visible reading anchors survive
 * a model release without DOM, line tables or detached editors. Native
 * contribution snapshots remain separately scoped to the same projection. */
export function captureSourceView(
  editor,
  lease,
  markers = [],
  { preferVisibleCaret = true, anchorLine } = {},
) {
  if (!lease || editor.getModel() !== lease.model) return null;
  const visible = editor.getVisibleRanges()[0];
  if (!visible) return null;
  if (
    anchorLine !== undefined &&
    (anchorLine < visible.startLineNumber || anchorLine > visible.endLineNumber)
  )
    return null;
  const { offset } = coordinates(lease),
    view = viewOf(lease);
  const first = { lineNumber: anchorLine ?? visible.startLineNumber, column: 1 },
    rect = editor.getDomNode()?.getBoundingClientRect(),
    layout = editor.getLayoutInfo(),
    firstPixel = editor.getScrolledVisiblePosition(first);
  // Anchor at the visible horizontal edge too. Prepending a window to a long
  // line changes its local columns; keeping only scrollLeft moves the text.
  const target =
    rect &&
    firstPixel &&
    editor.getTargetAtClientPoint(
      rect.left + layout.contentLeft + 1,
      rect.top + Math.max(0, firstPixel.top) + Math.max(1, firstPixel.height / 2),
    );
  const anchor = target?.position ?? first,
    pixel = editor.getScrolledVisiblePosition(anchor) ?? firstPixel,
    caret = editor.getPosition(),
    caretPixel = caret && editor.getScrolledVisiblePosition(caret),
    visibleCaret =
      preferVisibleCaret &&
      caretPixel &&
      caretPixel.top >= 0 &&
      caretPixel.top < layout.height &&
      caretPixel.left >= layout.contentLeft &&
      caretPixel.left < layout.contentLeft + layout.contentWidth,
    // A prepended fragment can make the first visible line much wider while
    // the selected definition on the following line stays unchanged. Keep a
    // visible caret's horizontal position, rather than scrolling that whole
    // definition away to preserve an incidental fragment of the preceding line.
    horizontal = visibleCaret ? caret : anchor,
    horizontalPixel = visibleCaret ? caretPixel : pixel;
  return {
    abi: ABI,
    loadOffset: lease.loadOffset,
    anchor: offset(anchor),
    anchorTop: pixel?.top ?? editor.getTopForLineNumber(anchor.lineNumber) - editor.getScrollTop(),
    horizontalAnchor: offset(horizontal),
    anchorLeft: horizontalPixel?.left,
    scrollLeft: editor.getScrollLeft(),
    selections: (editor.getSelections() ?? []).map((range) => ({
      start: offset({ lineNumber: range.selectionStartLineNumber, column: range.selectionStartColumn }),
      end: offset({ lineNumber: range.positionLineNumber, column: range.positionColumn }),
    })),
    markers: markers.map((range) => ({
      start: offset({ lineNumber: range.startLineNumber, column: range.startColumn }),
      end: offset({ lineNumber: range.endLineNumber, column: range.endColumn }),
    })),
    // Preserve upstream contribution state when restoring the same projection.
    // Folding ranges still require a logical adapter before arbitrary model
    // windows can share them; do not apply local line ranges to another window.
    native: { start: view.start, end: view.end, contributions: editor.saveViewState()?.contributionsState },
  };
}

export function restoreSourceView(editor, lease, state, { padViewport = false } = {}) {
  if (!isSourceViewState(state) || !sourceViewCovers(lease, state)) return false;
  const { point } = coordinates(lease),
    view = viewOf(lease);
  if (state.native?.start === view.start && state.native?.end === view.end && state.native.contributions)
    editor.restoreViewState({ ...editor.saveViewState(), contributionsState: state.native.contributions });
  if (state.selections.length)
    editor.setSelections(
      state.selections.map((range) => {
        const start = point(range.start),
          end = point(range.end);
        return {
          selectionStartLineNumber: start.lineNumber,
          selectionStartColumn: start.column,
          positionLineNumber: end.lineNumber,
          positionColumn: end.column,
        };
      }),
    );
  const anchor = point(state.anchor);
  if (padViewport) {
    // A short projected model cannot ordinarily scroll its first/last line
    // to the previous camera position. Native padding supplies only the empty
    // viewport area needed for that camera; it creates no fake source rows.
    const previousTop = editor.getRawOptions().padding?.top ?? 0,
      top = editor.getTopForLineNumber(anchor.lineNumber) - previousTop,
      bottom = editor.getBottomForLineNumber(editor.getModel().getLineCount()) - previousTop,
      paddingTop = Math.max(0, state.anchorTop - top),
      scrollTop = top + paddingTop - state.anchorTop,
      paddingBottom = Math.max(0, scrollTop + editor.getLayoutInfo().height - bottom - paddingTop);
    editor.updateOptions({ padding: { top: paddingTop, bottom: paddingBottom } });
  }
  editor.setScrollPosition(
    {
      scrollTop: editor.getTopForLineNumber(anchor.lineNumber) - state.anchorTop,
      scrollLeft: state.scrollLeft,
    },
    1,
  );
  const pixel = editor.getScrolledVisiblePosition(point(state.horizontalAnchor ?? state.anchor));
  if (pixel && Number.isFinite(state.anchorLeft))
    editor.setScrollPosition({ scrollLeft: editor.getScrollLeft() + pixel.left - state.anchorLeft }, 1);
  return true;
}
