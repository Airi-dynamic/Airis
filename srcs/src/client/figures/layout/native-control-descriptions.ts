/** Keep native title bubbles out of application controls without scanning the
 * document. Dynamic editor gutters and newly materialized reader rows use the
 * same delegated path. An iframe title names its browsing context, so retain it. */
export function suppressNativeControlTitles(root: Document, signal?: AbortSignal): void {
  const nativeDescriptions = new WeakMap<Element, { attribute: string; value: string }>();
  const dismissNativeTitles = (event: Event) => {
    for (const node of event.composedPath()) {
      if (!(node instanceof Element) || node.localName === "iframe" || !node.hasAttribute("title")) continue;
      const title = node.getAttribute("title")?.trim();
      if (title) {
        const previous = nativeDescriptions.get(node);
        if (previous && node.getAttribute(previous.attribute) === previous.value)
          node.removeAttribute(previous.attribute);
        const attribute =
          !node.hasAttribute("aria-label") &&
          !node.hasAttribute("aria-labelledby") &&
          !node.textContent?.trim()
            ? "aria-label"
            : "aria-description";
        if (!node.hasAttribute(attribute)) {
          node.setAttribute(attribute, title);
          nativeDescriptions.set(node, { attribute, value: title });
        }
      }
      node.removeAttribute("title");
    }
  };
  root.addEventListener("pointerover", dismissNativeTitles, { capture: true, signal });
  root.addEventListener("pointermove", dismissNativeTitles, { capture: true, passive: true, signal });
  root.addEventListener("focusin", dismissNativeTitles, { capture: true, signal });
}
