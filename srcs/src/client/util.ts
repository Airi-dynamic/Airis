/* ---------- 共享小工具（DOM / localStorage / 快捷键） ----------
   被 app / search / reticle 复用；改一处，各模块同步生效。 */

export const $ = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
  document.getElementById(id) as T | null;

/** Selection ownership must not serialize its text. Virtual interiors can be
 * absent while the native range and its two real endpoints remain valid. */
export const hasSelectionRange = (selection = getSelection()): boolean =>
  Boolean(selection?.rangeCount && !selection.isCollapsed);

export const LS = {
  leftOpen: "airi-left-open",
  rightOpen: "airi-right-open",
  leftW: "airi-left-w",
  rightW: "airi-right-w",
  topbar: "airi-topbar",
  mascot: "airi-mascot",
  tocSummary: "airi-toc-summary",
  tocSymbols: "airi-toc-symbols",
  primarySymbols: "airi-primary-symbols",
  secondarySymbols: "airi-secondary-symbols",
  tocPrimarySymbols: "airi-toc-primary-symbols",
  tocSecondarySymbols: "airi-toc-secondary-symbols",
  excerptPrimarySymbols: "airi-excerpt-primary-symbols",
  excerptSecondarySymbols: "airi-excerpt-secondary-symbols",
  tocFiles: "airi-toc-files",
  tocFollow: "airi-toc-follow",
  tocSourceCutoff: "airi-toc-source-cutoff",
  tocDepth: "airi-toc-depth",
  fontScale: "airi-font-scale",
  codeFontScale: "airi-code-font-scale",
  codeMenuFontScale: "airi-code-menu-font-scale",
  dslFontScale: "airi-dsl-font-scale",
  uiFontScale: "airi-ui-font-scale",
  guideFontScale: "airi-guide-font-scale",
  reticle: "airi-reticle",
  reticleAuto: "airi-reticle-auto",
  reticleTokenize: "airi-reticle-tokenize",
  reticleFollowLine: "airi-reticle-follow-line",
  reticleSight: "airi-reticle-sight",
  reticleLinkOpacity: "airi-reticle-link-opacity",
  reticleMotionSpeed: "airi-reticle-motion-speed",
  bookmarkCache: "airi-bookmark-cache",
  bookmarkCacheOpen: "airi-bookmark-cache-open",
  bookmarkCacheCapacity: "airi-bookmark-cache-capacity",
} as const;

export const SS = {
  bookmarkReturn: "airi-bookmark-return",
  bookmarkPending: "airi-bookmark-pending",
} as const;

export const lsGet = (k: string): string | null => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
export const lsSet = (k: string, v: string): void => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* private mode */
  }
};
export const ssGet = (k: string): string | null => {
  try {
    return sessionStorage.getItem(k);
  } catch {
    return null;
  }
};
export const ssSet = (k: string, v: string): void => {
  try {
    sessionStorage.setItem(k, v);
  } catch {
    /* private mode */
  }
};
export const ssRemove = (k: string): void => {
  try {
    sessionStorage.removeItem(k);
  } catch {
    /* private mode */
  }
};
export const isShortcutEditingTarget = (target: EventTarget | null): boolean => {
  const el = target instanceof Element ? target : document.activeElement;
  return !!el?.closest("input, textarea, select, [contenteditable='true'], [contenteditable='']");
};
export const consumePageShortcut = (e: KeyboardEvent): void => {
  e.preventDefault();
  e.stopPropagation();
};

export type ViewportCaret = { node: Node; offset: number };

type StandardCaretDocument = {
  caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
};

type LegacyCaretDocument = {
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
};

/**
 * Resolve the text caret nearest a viewport point. Firefox and current browser
 * engines expose caretPositionFromPoint; older WebKit/Chromium builds only
 * expose the legacy Range form. Keep that compatibility boundary in one place
 * so interaction modules do not each grow their own deprecated DOM branch.
 */
export const viewportCaret = (x: number, y: number): ViewportCaret | null => {
  const position = (document as unknown as StandardCaretDocument).caretPositionFromPoint?.(x, y);
  if (position) return { node: position.offsetNode, offset: position.offset };
  const range = (document as unknown as LegacyCaretDocument).caretRangeFromPoint?.(x, y);
  return range ? { node: range.startContainer, offset: range.startOffset } : null;
};

/** Native carets snap gaps and trailing space to nearby text. A gesture starts
 * text selection only over a rendered character; blank graph space can pan. */
export const viewportTextNodeAt = (x: number, y: number): Text | null => {
  const caret = viewportCaret(x, y),
    node = caret?.node;
  if (node?.nodeType !== Node.TEXT_NODE || !node.textContent?.trim()) return null;
  const text = node as Text,
    offset = caret?.offset ?? 0;
  // Either side of the insertion position can own the pointer's glyph.
  for (const start of [offset, offset - 1]) {
    if (start < 0 || start >= text.length) continue;
    const range = document.createRange();
    range.setStart(text, start);
    range.setEnd(text, start + 1);
    for (const rect of range.getClientRects())
      if (x >= rect.left - 1 && x <= rect.right + 1 && y >= rect.top - 1 && y <= rect.bottom + 1) return text;
  }
  return null;
};
