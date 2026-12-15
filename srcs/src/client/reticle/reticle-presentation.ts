/** Read the existing CV state; never own target selection, locks or geometry. */
export type ReticlePresentationState = "idle" | "acquiring" | "locked" | "pinned" | "offscreen" | "disabled";

/** The fixed sight lives at 50% of the animated frame. Keep the other end
 * at the actual pointer, even while the frame itself is moving. */
export function mountPointerSight(box: HTMLElement) {
  const ns = "http://www.w3.org/2000/svg";
  const layer = document.createElementNS(ns, "svg");
  const link = document.createElementNS(ns, "line");
  const mark = document.createElementNS(ns, "g");
  const cross = document.createElementNS(ns, "path");
  const dot = document.createElementNS(ns, "circle");
  layer.setAttribute("class", "rt-pointer-sight");
  layer.setAttribute("aria-hidden", "true");
  link.setAttribute("x1", "50%");
  link.setAttribute("y1", "50%");
  cross.setAttribute("d", "M-9 0H-3 M3 0H9 M0 -9V-3 M0 3V9");
  dot.setAttribute("r", "2.5");
  mark.append(cross, dot);
  layer.append(link, mark);
  box.append(layer);
  return (show: boolean, x: number, y: number) => {
    layer.toggleAttribute("data-visible", show);
    if (!show) return;
    link.setAttribute("x2", String(x));
    link.setAttribute("y2", String(y));
    mark.setAttribute("transform", `translate(${x} ${y})`);
  };
}

export function reticlePresentationState(
  classes: Pick<DOMTokenList, "contains">,
  phase: string,
): ReticlePresentationState {
  if (classes.contains("cv-disabled") || classes.contains("cv-exiting")) return "disabled";
  if (classes.contains("target-offscreen")) return "offscreen";
  if (classes.contains("persistent-lock") || classes.contains("manual-lock")) return "pinned";
  if (classes.contains("locked")) return "locked";
  return phase === "acquiring" ? "acquiring" : "idle";
}

export function initReticlePresentation(box: HTMLElement, companions: (Element | null)[]): void {
  let previous: ReticlePresentationState | undefined;
  const sync = () => {
    const state = reticlePresentationState(box.classList, box.dataset.cvPhase ?? "");
    if (state === previous) return;
    previous = state;
    for (const element of [box, ...companions]) element?.setAttribute("data-cv-state", state);
  };
  // Styles/geometry change on every tracking frame; deliberately don't observe them.
  const observer = new MutationObserver(sync);
  observer.observe(box, { attributes: true, attributeFilter: ["class", "data-cv-phase"] });
  sync();
  // A bfcache-restored page keeps the same CV DOM and needs its observer alive.
  addEventListener("pagehide", (event) => {
    if (!event.persisted) observer.disconnect();
  });
}
