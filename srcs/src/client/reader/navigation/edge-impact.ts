type ReaderEdge = "left" | "right" | "bottom";

const approachBand = 14;
const retreatDistance = 36;
const reboundInterval = 280;

/** A mouse impact is one approach from inside the reader. Leaving and
 * entering the window at the same edge is still part of that approach. */
export function bindEdgeImpact(
  edge: HTMLElement,
  side: ReaderEdge,
  activate: () => void,
  options: { signal?: AbortSignal; enabled?: (event: MouseEvent) => boolean } = {},
) {
  const { signal, enabled = () => true } = options;
  const horizontal = side === "bottom";
  let previous: number | undefined;
  let armed = false;
  let lastGesture = -Infinity;
  let lastImpact = -Infinity;
  const interrupt = () => {
    previous = undefined;
    armed = false;
  };
  const handle = (event: PointerEvent, exiting = false) => {
    if (event.pointerType !== "mouse" || event.buttons) {
      interrupt();
      return;
    }
    const { clientX: x, clientY: y } = event;
    const distance = horizontal ? innerHeight - y : side === "left" ? x : innerWidth - x;
    const prior = previous;
    const canImpact = armed;
    if (exiting) {
      // A final outward event can complete an approach, but cannot rearm it.
      interrupt();
    } else {
      if (x < 0 || x >= innerWidth || y < 0 || y >= innerHeight) {
        interrupt();
        return;
      }
      previous = distance;
      // The first sample after re-entry can establish the retreat, but
      // cannot also fire an impact. Near-edge re-entry leaves it disarmed.
      if (distance >= retreatDistance) armed = true;
    }
    if (!canImpact || prior === undefined || distance >= prior || distance > (exiting ? 1 : approachBand))
      return;
    if (!enabled(event)) return;
    const bounds = edge.getBoundingClientRect();
    const cross = horizontal ? event.clientX : event.clientY;
    if (!bounds.width || !bounds.height || getComputedStyle(edge).visibility !== "visible") return;
    if (
      cross < (horizontal ? bounds.left : bounds.top) ||
      cross >= (horizontal ? bounds.right : bounds.bottom)
    )
      return;
    if (performance.now() - lastImpact < reboundInterval) return;
    armed = false;
    lastImpact = lastGesture = performance.now();
    activate();
  };
  document.addEventListener("pointermove", (event) => handle(event), {
    capture: true,
    passive: true,
    signal,
  });
  document.addEventListener(
    "pointerout",
    (event) => {
      if (!event.relatedTarget) handle(event, true);
    },
    { capture: true, passive: true, signal },
  );
  document.addEventListener("pointercancel", interrupt, { signal });
  addEventListener("blur", interrupt, { signal });
  edge.addEventListener(
    "click",
    (event) => {
      if (
        event.detail > 0 &&
        event instanceof PointerEvent &&
        event.pointerType === "mouse" &&
        performance.now() - lastGesture < reboundInterval
      )
        return;
      if (!enabled(event)) return;
      armed = false;
      lastImpact = performance.now();
      activate();
    },
    { signal },
  );
}
