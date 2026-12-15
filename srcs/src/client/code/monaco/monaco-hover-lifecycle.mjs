/** Pinned native participant hook: markup token slots live exactly as long as the visible hover. */
import {
  HoverParticipantRegistry,
  RenderedHoverParts,
} from "monaco-editor/editor/contrib/hover/browser/hoverTypes.js";
import { ContentHoverWidget } from "monaco-editor/editor/contrib/hover/browser/contentHoverWidget.js";
import { bindEditorOverlayOwner } from "./editor-overlay-owner.mjs";

const detachHover = new WeakMap();
const setRenderedHover = ContentHoverWidget.prototype._setRenderedHover;
ContentHoverWidget.prototype._setRenderedHover = function (rendered) {
  setRenderedHover.call(this, rendered);
  if (rendered && !detachHover.has(this)) {
    detachHover.set(this, bindEditorOverlayOwner(this._editor, this.getDomNode()));
  } else if (!rendered) {
    detachHover.get(this)?.();
    detachHover.delete(this);
  }
};

// Native hover still chooses/flips/resizes itself. Supply the real viewport space instead
// of the document surface's potentially thousands-of-lines page bounds and fixed 30px inset.
for (const [method, above] of [
  ["_availableVerticalSpaceAbove", true],
  ["_availableVerticalSpaceBelow", false],
]) {
  const upstream = ContentHoverWidget.prototype[method];
  ContentHoverWidget.prototype[method] = function (position) {
    const editor = this._editor;
    if (editor.getOverflowWidgetsDomNode()?.id !== "airi-monaco-overlays")
      return upstream.call(this, position);
    const p = editor.getScrolledVisiblePosition(position),
      box = editor.getDomNode().getBoundingClientRect();
    if (!p) return 0;
    const viewport = window.visualViewport;
    const top = viewport?.offsetTop ?? 0,
      bottom = top + (viewport?.height ?? innerHeight);
    const bars = [...document.querySelectorAll(".topbar, #topbar, .airi-source-reader header")]
      .map((node) => node.getBoundingClientRect())
      .filter((rect) => rect.top <= top + 1 && rect.bottom < bottom / 3);
    const boundary = Math.max(top + 8, ...bars.map((rect) => rect.bottom + 8));
    const tokenTop = box.top + p.top;
    return Math.max(0, above ? tokenTop - boundary : bottom - tokenTop - p.height - 12);
  };
}
const cleanup = new WeakMap();
class StaticHoverLifecycle {
  constructor(editor) {
    this.editor = editor;
    this.hoverOrdinal = 10000;
  }
  computeSync() {
    return [];
  }
  renderHoverParts() {
    return new RenderedHoverParts([]);
  }
  handleHide() {
    cleanup.get(this.editor)?.();
  }
}
HoverParticipantRegistry.register(StaticHoverLifecycle);
export function onNativeHoverHide(editor, release) {
  cleanup.set(editor, release);
  return {
    dispose() {
      if (cleanup.get(editor) === release) cleanup.delete(editor);
      release();
    },
  };
}
