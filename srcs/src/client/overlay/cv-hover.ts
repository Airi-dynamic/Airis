import { notifyReaderLayout, readerGeometry } from "../reading/layout/reader-geometry";

const selector = [
  ".reader-info-preview",
  ".section-evidence",
  ".dsl-detail-popover",
  ".cb-guide-panel",
  ".tb-crumb-full",
  ".tb-help-pop",
  ".tb-cv-pop",
].join(",");

/** Explicit CV pins own the whole information surface, not an incidental word. */
export const cvHoverSurface = (target: Element | null): HTMLElement | null =>
  target?.closest<HTMLElement>(selector) ?? null;

let held: HTMLElement | null = null;
let releaseStyle: (() => void) | null = null;
let frame = 0;
export const isCvHoverHeld = (surface: Element | null): boolean => !!surface && surface === held;
export const cvHoverHeldSurface = (): HTMLElement | null => held;

/** A retained disclosure is a viewport snapshot of the same live component.
 * Its trigger may scroll away or be virtualized; its controls and DOM remain.
 * Restore only styles still owned here when the explicit pin is released. */
export function setCvHoverHold(target: Element | null): void {
  const next = cvHoverSurface(target);
  if (next === held) return;
  const previous = held;
  cancelAnimationFrame(frame);
  frame = 0;
  held = null;
  releaseStyle?.();
  releaseStyle = null;
  previous?.removeAttribute("data-cv-hover-held");
  if (next) {
    const rect = next.getBoundingClientRect();
    // Responsive topbar layouts can hide an entire trigger container. A native
    // popover still inherits that display:none/inert state, so retain these
    // self-contained surfaces outside it until the explicit pin is released.
    const portal = next.matches(".tb-crumb-full,.tb-help-pop,.tb-cv-pop")
      ? document.createComment("cv-hover-home")
      : null;
    if (portal) {
      next.before(portal);
      document.body.append(next);
    }
    const saved = new Map<string, [string, string]>();
    const written = new Map<string, string>();
    const write = (name: string, value: string) => {
      if (!saved.has(name))
        saved.set(name, [next.style.getPropertyValue(name), next.style.getPropertyPriority(name)]);
      if (next.style.getPropertyValue(name) === value && !next.style.getPropertyPriority(name)) return false;
      next.style.setProperty(name, value);
      // CSSOM normalizes values such as 0 -> 0px and calc() term order.
      // Compare against that representation when restoring our own writes.
      written.set(name, next.style.getPropertyValue(name));
      return true;
    };
    const promoted = !next.hasAttribute("popover");
    held = next;
    next.setAttribute("data-cv-hover-held", "");
    for (const [name, value] of Object.entries({
      position: "fixed",
      margin: "0",
      "box-sizing": "border-box",
      right: "auto",
      bottom: "auto",
      left: rect.left + "px",
      top: rect.top + "px",
      width: rect.width + "px",
      "min-width": "0",
      "max-width": "calc(100vw - 24px)",
      opacity: "1",
      visibility: "visible",
      transform: "none",
      "pointer-events": "auto",
    }))
      write(name, value);
    if (promoted) {
      next.popover = "manual";
      next.showPopover?.();
    }
    const place = () => {
      if (held !== next || !next.isConnected) return;
      const top = Math.min(innerHeight - 12, readerGeometry().top + 8);
      let changed = write("max-height", Math.max(1, innerHeight - top - 12) + "px");
      const box = next.getBoundingClientRect();
      changed =
        write("left", Math.max(12, Math.min(innerWidth - box.width - 12, box.left)) + "px") || changed;
      changed =
        write("top", Math.max(top, Math.min(innerHeight - box.height - 12, box.top)) + "px") || changed;
      if (changed) notifyReaderLayout("cv-hover-bounds");
    };
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        place();
      });
    };
    const lifetime = new AbortController();
    for (const type of ["resize", "airi:reader-layout"])
      addEventListener(type, schedule, { signal: lifetime.signal });
    place();
    releaseStyle = () => {
      lifetime.abort();
      if (promoted) {
        if (next.matches(":popover-open")) next.hidePopover();
        next.removeAttribute("popover");
      }
      if (portal) {
        portal.replaceWith(next);
      }
      for (const [name, [value, priority]] of saved)
        if (
          next.style.getPropertyValue(name) === written.get(name) &&
          !next.style.getPropertyPriority(name)
        ) {
          if (value) next.style.setProperty(name, value, priority);
          else next.style.removeProperty(name);
        }
    };
  }
  dispatchEvent(new CustomEvent("airi:cv-hover-change", { detail: { previous, surface: held } }));
  notifyReaderLayout("cv-hover");
}

/** Component owners use this for explicit dismissal or disposal, never on leave. */
export function dismissCvHover(surface: Element): void {
  if (surface === held) dispatchEvent(new CustomEvent("airi:cv-hover-dismiss", { detail: { surface } }));
}
