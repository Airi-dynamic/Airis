import { searchNavigationPending } from "../search/ui/navigation-state";
import { bindEdgeImpact } from "./navigation/edge-impact";
import { hasSelectionRange } from "../util";

const hoverBand = 22;
const hoverTravel = 8;
const hoverDelay = 190;
const leaveDelay = 460;
const windowLeaveDelay = 850;

/** Transient hover state never enters reader preferences. */
export function initRightOverlay(
  pane: HTMLElement,
  entry: HTMLButtonElement,
  state: { open: () => boolean; set: (open: boolean) => void },
): void {
  const edge = document.getElementById("right-edge");
  const drawer = () => pane.parentElement?.classList.contains("is-narrow");
  let leave = 0,
    composing = false,
    dragging = false,
    inside = false,
    transient = false,
    pinned = false;
  let hover: { x: number; y: number; timer: number } | undefined;
  let hoverBlocked = false;
  let nearEdge = false;
  let minimapGesture = false,
    suppressEdge = false;
  let navigationRevision: number | undefined;
  const clear = () => {
    clearTimeout(leave);
    leave = 0;
  };
  const clearHover = () => {
    if (hover) clearTimeout(hover.timer);
    hover = undefined;
  };
  const held = () =>
    pinned ||
    navigationRevision !== undefined ||
    pane.hasAttribute("data-right-search-used") ||
    pane.hasAttribute("data-page-search") ||
    minimapGesture ||
    !!document.querySelector("#reading-map:hover") ||
    composing ||
    dragging ||
    pane.contains(document.activeElement) ||
    (hasSelectionRange() &&
      (pane.contains(getSelection()?.anchorNode ?? null) ||
        pane.contains(getSelection()?.focusNode ?? null)));
  const closeLater = (force = false, delay = leaveDelay) => {
    if (leave || drawer() || !state.open() || (!transient && !force)) return;
    leave = window.setTimeout(() => {
      leave = 0;
      if (!drawer() && !inside && !held()) close();
    }, delay);
  };
  const setPinned = (value: boolean) => {
    pinned = value;
    pane.toggleAttribute("data-edge-pinned", value);
    if (edge) {
      edge.setAttribute("aria-pressed", String(value));
      edge.title = value ? "右侧目录已固定" : "右侧目录自动收起";
    }
  };
  const close = () => {
    state.set(false);
  };
  const reveal = () => {
    clear();
    clearHover();
    if (state.open()) return;
    if (!pane.hasAttribute("data-page-search") && !pane.hasAttribute("data-right-search-used"))
      dispatchEvent(new Event("airi:right-documents"));
    // A pointer reveal must not move keyboard focus into the pane.
    transient = true;
    inside = true;
    state.set(true);
  };
  const surfaces = [
    pane,
    document.getElementById("div-right"),
    document.getElementById("reading-map"),
  ].filter((node): node is HTMLElement => node instanceof HTMLElement);
  const railSelector = '[data-scroll-region="right"]';
  const isRightSurface = (target: EventTarget | null) =>
    target instanceof Element &&
    (target === edge ||
      !!target.closest(railSelector) ||
      surfaces.some((surface) => surface.contains(target)));
  const edgeAvailable = () => !drawer() && !minimapGesture && !suppressEdge;
  // On a touch-capable display, the document scrollbar fills most of the hover band.
  const edgeCanOpenFrom = (target: EventTarget | null) =>
    edgeAvailable() && !(target instanceof Element && target.closest("#reading-map, [data-scroll-region]"));
  if (edge) {
    bindEdgeImpact(
      edge,
      "right",
      () => {
        clear();
        clearHover();
        if (!state.open()) reveal();
        else if (!pinned) setPinned(true);
        else close();
      },
      { enabled: (event) => edgeCanOpenFrom(event.target) },
    );
    const checkHover = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      const { clientX: x, clientY: y } = event;
      const distance = innerWidth - x;
      const bounds = distance >= 0 && distance <= hoverBand ? edge.getBoundingClientRect() : undefined;
      nearEdge = !!bounds?.width && y >= bounds.top && y < bounds.bottom;
      const overPane = nearEdge || isRightSurface(event.target);
      if (overPane !== inside) {
        inside = overPane;
        if (inside) clear();
        else closeLater();
      }
      if (!nearEdge) {
        if (distance > hoverBand) {
          hoverBlocked = false;
          if (!minimapGesture) suppressEdge = false;
        }
      }
      if (!nearEdge || event.buttons || hoverBlocked || !edgeCanOpenFrom(event.target) || state.open()) {
        clearHover();
        return;
      }
      if (hover && Math.hypot(x - hover.x, y - hover.y) <= hoverTravel) return;
      clearHover();
      hover = {
        x,
        y,
        timer: window.setTimeout(() => {
          hover = undefined;
          if (
            edgeCanOpenFrom(document.elementFromPoint(x, y)) &&
            edge.offsetWidth &&
            getComputedStyle(edge).visibility === "visible"
          )
            reveal();
        }, hoverDelay),
      };
    };
    document.addEventListener("pointermove", checkHover, { capture: true, passive: true });
    document.addEventListener(
      "pointerover",
      (event) => {
        if (event.pointerType !== "mouse") return;
        if (isRightSurface(event.target)) {
          inside = true;
          clear();
        }
        if (!event.relatedTarget) checkHover(event);
      },
      true,
    );
    document.addEventListener(
      "pointerout",
      (event) => {
        if (event.pointerType !== "mouse" || isRightSurface(event.relatedTarget)) return;
        if (!event.relatedTarget) {
          clearHover();
          inside = false;
          clear();
          closeLater(false, windowLeaveDelay);
        } else if (isRightSurface(event.target)) {
          inside = false;
          closeLater();
        }
      },
      true,
    );
    document.addEventListener("wheel", clearHover, { capture: true, passive: true });
    addEventListener("blur", clearHover);
  }
  setPinned(false);
  addEventListener("airi:minimap-gesture", (event) => {
    const detail = (event as CustomEvent).detail;
    minimapGesture = !!detail.active;
    suppressEdge = minimapGesture || innerWidth - detail.clientX <= hoverBand;
    clearHover();
    if (!minimapGesture) closeLater();
  });
  pane.addEventListener("focusin", clear);
  pane.addEventListener("focusout", () => closeLater());
  pane.addEventListener("compositionstart", () => {
    composing = true;
    clear();
  });
  pane.addEventListener("compositionend", () => {
    composing = false;
    closeLater();
  });
  const releasePointer = () => {
    dragging = false;
    closeLater();
  };
  addEventListener("pointerup", releasePointer);
  addEventListener("pointercancel", releasePointer);
  document.addEventListener("selectionchange", () => closeLater());
  document.addEventListener(
    "pointerdown",
    (event) => {
      clearHover();
      if (event.pointerType !== "mouse") return;
      hoverBlocked = innerWidth - event.clientX <= hoverBand;
      dragging = isRightSurface(event.target);
      if (dragging) clear();
    },
    { capture: true },
  );
  addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || event.defaultPrevented || !state.open() || event.isComposing) return;
      // Details popovers own their first Escape.
      if (document.documentElement.classList.contains("has-dsl-detail")) return;
      clear();
      close();
      entry.focus({ preventScroll: true });
      event.preventDefault();
      event.stopPropagation();
    },
    // Inner search editors, completion lists and details own the first Escape.
    // Only an unhandled event may dismiss their containing document pane.
  );
  addEventListener("airi:right-visibility", (event) => {
    if ((event as CustomEvent).detail.open) return;
    if (transient || pinned) hoverBlocked = nearEdge;
    clear();
    clearHover();
    transient = false;
    setPinned(false);
  });
  document.addEventListener("click", (event) => {
    if (
      event.button !== 0 ||
      !(event.target instanceof Element) ||
      !event.target.closest("#content-wrap") ||
      event.target.closest("#page-delivery-status") ||
      !pane.hasAttribute("data-right-search-used") ||
      composing
    )
      return;
    dispatchEvent(new Event("airi:right-documents"));
    if (!pinned) close();
  });
  // Keep the reading column stable until the explicit destination commits.
  addEventListener("airi:reader-navigation", (event) => {
    const detail = (event as CustomEvent).detail;
    if (detail.active) {
      navigationRevision = detail.revision;
      clear();
      return;
    }
    if (navigationRevision !== detail.revision) return;
    navigationRevision = undefined;
    if (detail.status === "settled") {
      // Return paths already own their focus handoff, even when placing the
      // saved reading point requires a later navigation commit.
      if (detail.intent !== "restore")
        (document.getElementById(detail.id) as HTMLElement | null)?.focus({ preventScroll: true });
      inside = false;
    }
    closeLater(true);
  });
  // Selecting a search result hands ownership back to the article.
  addEventListener("airi:search-state", () => {
    if (searchNavigationPending()) return;
    if (document.getElementById("content-wrap")?.contains(document.activeElement)) {
      inside = false;
      closeLater(true);
    }
  });
}
