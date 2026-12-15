import { quadrantPlotWidth } from "../../../shared/figures/quadrant-geometry.mjs";
/** A private member batch and an ordinary native capture use the same real
 * caption widths before reading their boxes. The committed member window
 * derives these widths from its already-published group geometry. */
export function prepareQuadrantNativeWidths(figure: HTMLElement, available: number): void {
  if (figure.dataset.dgDomain !== "quadrant") return;
  const width = quadrantPlotWidth(available);
  for (const caption of figure.querySelectorAll<HTMLElement>("[data-dg-quadrant-slot]"))
    caption.style.width = (caption.classList.contains("qdr-zone") ? width / 2 : width) + "px";
}

export function quadrantNativeLabelCap(figure: HTMLElement, available: number): number {
  const scale = Math.max(1, (parseFloat(getComputedStyle(figure).fontSize) || 17) / 17);
  return Math.max(160 * scale, Math.min(260 * scale, available * 0.26));
}
