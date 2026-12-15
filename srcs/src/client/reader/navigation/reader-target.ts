import type { ObservationKind } from "../../reticle/reticle-behavior";
export const readingDslRoots = ".custom-block,[data-diagram],.gauge,.bl-bit-layout,[data-chain],.own-canvas";
/** One classification for CV observation and the reading surface's feedback. */
export function readerTargetKind(element: Element): ObservationKind {
  if (element.matches("h1,h2,h3,h4,h5,h6")) return "heading";
  if (element.matches("a,button,[role=button]")) return "link";
  if (element.matches("input,select,textarea")) return "field";
  if (element.matches("code,pre,kbd,samp") || element.closest("pre")) return "code";
  if (element.matches("figure,svg,canvas,img") || element.closest(readingDslRoots)) return "figure";
  return "text";
}
let current: Element | null = null;
export function publishReaderTarget(target: Element | null): void {
  if (current === target) return;
  current?.removeAttribute("data-cv-target");
  current = target;
  const kind = target ? readerTargetKind(target) : null;
  if (target && kind) target.setAttribute("data-cv-target", kind);
  dispatchEvent(new CustomEvent("airi:reader-target", { detail: { target, kind } }));
}
