import { setReadingDisclosure } from "../reading/windows/section-folds";

/** Native structures use the document's disclosure transaction. The browser must not
 * first close its mounted fragment while unmounted children still read as open.
 * Legacy deliveries retain their ordinary details behavior. */
export function bindFiletreeReading(content: HTMLElement): void {
  const change = (target: Element, event: Event) => {
    const summary = target.closest("summary"),
      details = summary?.parentElement;
    if (
      !(details instanceof HTMLDetailsElement) ||
      // The figure legend is a reader-owned floating control, not authored
      // folded content. Its existing native toggle/placement owns this event.
      details.matches(".reader-block-guide") ||
      !details.dataset.logicalNode ||
      !details.closest("[data-native-structure]") ||
      !details.closest("article[data-logical-window]")
    )
      return;
    const preparing = setReadingDisclosure(details, !details.open);
    if (!preparing) return;
    event.preventDefault();
    void preparing.catch((error) => {
      if (error?.name !== "AbortError") console.error("结构块开合未能提交", error);
    });
  };
  content.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (
      !target ||
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      target.closest("a,button,input,select,textarea")
    )
      return;
    change(target, event);
  });
  content.addEventListener("keydown", (event) => {
    const target = event.target instanceof HTMLElement ? event.target : null;
    if ((event.key === "Enter" || event.key === " ") && target?.matches("summary,.ft-row"))
      change(target, event);
  });
}
