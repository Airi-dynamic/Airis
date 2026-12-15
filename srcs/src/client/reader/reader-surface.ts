import { setCvHoverHold } from "../overlay/cv-hover";

/** User intent, independent of the decorative CV animation and idle observation. */
type MainSurface = "document" | "source" | "terminal";
export type ReaderSurface = MainSurface | "explorer" | "outline" | "context" | "right" | "bookmarks";
export function notifySidebarLayout(
  surface: "outline" | "explorer" | "bookmarks" | "context",
  detail?: { geometry?: boolean; appearance?: boolean },
) {
  dispatchEvent(new CustomEvent("airi:sidebar-layout", { detail: { surface, ...detail } }));
}
let focus: ReaderSurface = "document";
let contextOutline: HTMLElement | null = null;
let initialized = false;
let locked: Element | null = null;
export const readerSurfaceLockedTarget = (): Element | null => locked;
let point: { x: number; y: number } | null = null;
let keyboard = false;
const listeners = new Set<(surface: ReaderSurface) => void>();
let terminalContent: { element: HTMLElement; inert: boolean } | undefined;
function publishFocus(target: Element | null) {
  if (
    target?.closest(
      "[data-reader-minimap],.reading-map,.bookmark-drag-layer,.bookmark-placeholder,.bookmark-cache-head,.reader-info-preview,.section-evidence,#topbar,.reader-workspace-tabs",
    )
  )
    return;
  const owner = target?.closest<HTMLElement>("[data-reader-surface]");
  const surface = owner?.dataset.readerSurface as ReaderSurface | undefined;
  if (target && !surface) return;
  const next = surface ?? activeReadingSurface(),
    nextContext = surface === "context" ? owner! : null;
  if (next === focus && contextOutline === nextContext) return;
  focus = next;
  contextOutline = nextContext;
  for (const listener of listeners) listener(next);
  dispatchEvent(new CustomEvent("airi:reader-focus", { detail: { surface: next } }));
}
export function subscribeReadingSurface(listener: (surface: ReaderSurface) => void, signal: AbortSignal) {
  if (signal.aborted) return;
  listeners.add(listener);
  listener(focusedReadingSurface());
  signal.addEventListener("abort", () => listeners.delete(listener), { once: true });
}
/** Re-evaluate after an overlay or content replacement without manufacturing input. */
export function refreshReadingSurface() {
  if (keyboard) return;
  const target = point
    ? document.elementFromPoint(point.x, point.y)
    : ([...document.querySelectorAll(":hover")].at(-1) ?? null);
  publishFocus(target);
}
export function setReaderSurfaceLock(target: Element | null) {
  locked = target;
  setCvHoverHold(target);
  // CV observation/pinning does not represent a new pointer or keyboard intent.
  dispatchEvent(new CustomEvent("airi:reader-surface-lock", { detail: { target: locked, surface: focus } }));
}
export const activeReadingSurface = (): MainSurface => {
  const main = document.documentElement.dataset.readerMain;
  return main === "source" || main === "terminal" ? main : "document";
};
export const focusedContextOutline = () =>
  activeReadingSurface() === "document" &&
  contextOutline?.isConnected &&
  !contextOutline.closest("[hidden],[inert]")
    ? contextOutline
    : null;
export const focusedReadingSurface = () =>
  focus === "context" && !focusedContextOutline() ? activeReadingSurface() : focus;
export function activateReadingSurface(value: MainSurface, intent: "selection" | "navigation" = "selection") {
  const previous = activeReadingSurface();
  if (previous === value) return;
  // Owners restore inherited interaction state before consumers measure the
  // newly visible surface. This phase performs writes only; the existing
  // surface event still observes the committed main surface.
  dispatchEvent(
    new CustomEvent("airi:reader-surface-will-change", {
      detail: { main: value, previous, intent },
    }),
  );
  if (terminalContent) {
    terminalContent.element.inert = terminalContent.inert;
    terminalContent = undefined;
  }
  if (value === "terminal") {
    const element = document.getElementById("content-wrap");
    if (element) {
      terminalContent = { element, inert: element.inert };
      element.inert = true;
    }
  }
  document.documentElement.dataset.readerMain = value;
  if (value === "terminal" || focus === "terminal") publishFocus(null);
  dispatchEvent(new CustomEvent("airi:reader-surface", { detail: { main: value, intent } }));
}
export function installDocumentSkip(page: HTMLElement) {
  // Virtual outlines can keep mounting more rows as Tab advances. Move focus
  // into the reader without routing to a fragment or losing the reading point.
  const skip = document.createElement("button");
  skip.type = "button";
  skip.className = "reader-skip-to-content";
  skip.textContent = "跳到正文";
  skip.addEventListener("click", () => {
    if (activeReadingSurface() !== "document") return;
    page.tabIndex = -1;
    page.focus({ preventScroll: true });
  });
  document.body.prepend(skip);
}
export function initReaderSurfaces() {
  if (initialized) return;
  initialized = true;
  const update = (event: PointerEvent) => {
    if (event.pointerType === "touch" && event.type !== "pointerdown") return;
    keyboard = false;
    point = { x: event.clientX, y: event.clientY };
    publishFocus(event.target instanceof Element ? event.target : null);
  };
  for (const type of ["pointerover", "pointermove", "pointerdown"] as const)
    document.addEventListener(type, update, { passive: true, capture: true });
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Tab" || event.key.startsWith("Arrow")) keyboard = true;
    },
    { capture: true },
  );
  document.addEventListener("focusin", (event) => {
    if (keyboard) publishFocus(event.target instanceof Element ? event.target : null);
  });
  for (const type of [
    "airi:reader-ready",
    "airi:pointer-ownership",
    "airi:reader-surface",
    "airi:sidebar-layout",
    "airi:right-visibility",
    "airi:bookmarks-visibility",
    "compiler:patch-committed",
  ])
    addEventListener(type, () => queueMicrotask(refreshReadingSurface));
  refreshReadingSurface();
}
