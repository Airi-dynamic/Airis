const shellSelector = ":is(.source-context,.reader-code).reader-block-shell";
const preSelector = "pre[data-code-surface=editor]";
const chromeSelector = ".reader-block-toggle,.reader-block-tools,.rt-pair-strip";

export function readerCodeExcerpt(target: Element | null) {
  if (target?.matches(preSelector) && target.closest(`${shellSelector} > details[open]`))
    return target as HTMLElement;
  if (target?.matches(shellSelector))
    return target.querySelector<HTMLElement>(
      `:scope > details[open] > ${preSelector}, :scope > details[open] > .airi-code-frame > ${preSelector}`,
    );
  return null;
}

export function excerptChrome(node: Element | null, pre: HTMLElement) {
  const chrome = node?.closest(chromeSelector);
  return chrome && chrome.closest(shellSelector) === pre.closest(shellSelector) ? chrome : null;
}

export function excerptOverlay(node: Element | null, pre: HTMLElement) {
  const overlay = node?.closest<HTMLElement>("[data-code-overlay-owner]");
  const editor = pre.parentElement?.querySelector<HTMLElement>(
    ":scope > .airi-code-viewport[data-code-overlay-editor]",
  );
  return overlay && editor?.dataset.codeOverlayEditor === overlay.dataset.codeOverlayOwner ? overlay : null;
}

export function excerptEditorControl(node: Element | null, pre: HTMLElement) {
  const widget = node?.closest(".find-widget,.monaco-scrollable-element > .scrollbar,.reference-zone-widget");
  return Boolean(widget && widget.closest(".airi-code-frame") === pre.parentElement);
}

export function excerptOverview(details: Element) {
  return details.querySelector<HTMLElement>(":scope > .reader-code-overview");
}

export function excerptHeaderBottom(pre: HTMLElement) {
  const details = pre.closest("details.reader-block[open]");
  const title = details?.querySelector(":scope > .reader-block-toggle");
  const strip = details && excerptOverview(details)?.querySelector(".rt-pair-strip:not([inert])");
  return Math.max(
    title?.getBoundingClientRect().bottom ?? -Infinity,
    strip?.getBoundingClientRect().bottom ?? -Infinity,
  );
}
