/** Text in a visually clipped accessibility description still has line boxes.
 * The scanner and collision layout must agree on which runs are painted.
 * Keep the description in the document for assistive technology. */
export const nonVisualText = "[hidden],[inert],script,style,template,.dsl-detail-description,.sr-only";
export function suppressesText(style: CSSStyleDeclaration): boolean {
  return (
    style.display === "none" ||
    style.contentVisibility === "hidden" ||
    style.clipPath === "inset(50%)" ||
    style.clip === "rect(0px, 0px, 0px, 0px)"
  );
}

const closed = "details:not([open])";
const summary = (details: Element) => details.querySelector(":scope > summary");

export function renderedChildren(element: Element) {
  return element.matches(closed) ? [summary(element)] : element.childNodes;
}

export const excludedFromScan =
  nonVisualText +
  ',pre,math,noscript,br,input,select,textarea,img,iframe,canvas,title,desc,metadata,[aria-hidden="true"],[contenteditable]:not([contenteditable="false"]),[data-search-copy]';

export function canInspectText(element: Element, isSource: boolean) {
  // A source excerpt may itself be a pre, but its ancestors must be readable.
  const root = isSource && element.matches("pre") ? element.parentElement : element;
  if (root?.closest(excludedFromScan)) return false;
  for (
    let details = element.parentElement?.closest(closed);
    details;
    details = details.parentElement?.closest(closed)
  ) {
    if (!summary(details)?.contains(element)) return false;
  }
  return true;
}
