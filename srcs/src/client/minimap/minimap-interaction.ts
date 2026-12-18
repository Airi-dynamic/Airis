import { MinimapController, progressThumbHeight } from "./minimap-camera.mjs";
import type { ownPointer as OwnPointer } from "../overlay/pointer-ownership";
import { fixedControlContact } from "../overlay/fixed-control-contact";

const zoomStep = 40; // Same step as moving the minimap horizontally by 40 CSS pixels.

export interface ReadingSurfaceSnapshot {
  provider: string;
  scrollTargetId: string;
  /** Live owner identity; equal profile strings cannot certify a replaced source. */
  sourceIdentity?: object;
  profile: string;
  revision: number;
  total: number;
  presentation?: string;
  viewportTop: number;
  viewportHeight: number;
  documentProgress?: Readonly<{ position: number; maximum: number }>;
  sourceWidth: number;
  /** No far pixels exist; the camera may not widen beyond the native band. */
  nativeOnly?: boolean;
  touchNavigation?: boolean;
  width: number;
  height: number;
  paintRevision?: number;
  background?: string;
  underlay?: Readonly<{ profile: string; top: number; height: number }>;
  marks?: ReadonlyArray<Readonly<{ position: number; count: number }>>;
  address?: Readonly<{ owner: string; offset: number }>;
  folds?: ReadonlyArray<readonly [string, boolean]>;
}
/** DOM adapter owns pointer capture; providers alone own scrolling and geometry. */
export function bindMinimapInteraction(
  element: HTMLElement,
  ownPointer: typeof OwnPointer,
  options: {
    snapshot: () => ReadingSurfaceSnapshot | null;
    navigate: (
      center: number,
      final: boolean,
      snapshot: ReadingSurfaceSnapshot,
      touchDrag?: "track" | "map",
    ) => void;
    navigateEdge: (end: boolean, snapshot: ReadingSurfaceSnapshot) => boolean;
    repaint: () => void;
    signal: AbortSignal;
    begin?: () => void;
    end?: (cancelled: boolean) => void;
    handle?: HTMLElement;
  },
) {
  const controller = new MinimapController();
  let frozen: ReadingSurfaceSnapshot | null = null,
    lastSurface: ReadingSurfaceSnapshot | null = null,
    latest: number | null = null,
    navigationFrame = 0,
    recenterTimer = 0;
  type Point = {
    x: number;
    y: number;
    type: string;
    stop?: () => void;
    coordinates?: ReturnType<typeof fixedControlContact>;
  };
  const pointers = new Map<string, Point>();
  let touchOrigin: number | undefined;
  let touchLayoutWidth: number | undefined;
  let pinch: { distance: number; anchor: number; view: ReturnType<MinimapController["camera"]> } | undefined;
  let multiTouch = false;
  const current = () => options.snapshot();
  const clearNavigation = () => {
    if (navigationFrame) cancelAnimationFrame(navigationFrame);
    navigationFrame = 0;
    latest = null;
  };
  const navigate = (center: number, final = false, settleTarget = final, touchDrag?: "track" | "map") => {
    latest = center;
    if (final) {
      cancelAnimationFrame(navigationFrame);
      navigationFrame = 0;
      const surface = frozen ?? current();
      if (surface) options.navigate(center, settleTarget, surface, touchDrag);
      latest = null;
    } else if (!navigationFrame)
      navigationFrame = requestAnimationFrame(() => {
        navigationFrame = 0;
        const surface = frozen ?? current();
        if (surface && latest !== null) options.navigate(latest, false, surface);
      });
  };
  const handle = options.handle ?? element.querySelector<HTMLElement>(".reading-render-viewport") ?? element;
  element.style.touchAction = "none";
  element.dataset.readerMinimap = "";
  element.tabIndex = -1;
  element.removeAttribute("role");
  element.removeAttribute("aria-orientation");
  handle.tabIndex = 0;
  handle.setAttribute("role", "scrollbar");
  handle.setAttribute("aria-orientation", "vertical");
  handle.setAttribute("aria-label", "阅读位置");
  handle.style.pointerEvents = "auto";
  handle.dataset.minimapHandle = "";
  const canvas = element.querySelector("canvas");
  canvas?.setAttribute("tabindex", "-1");
  canvas?.setAttribute("aria-hidden", "true");
  const progress = document.createElement("div");
  progress.className = "minimap-progress";
  progress.ariaHidden = "true";
  const thumb = document.createElement("i");
  progress.append(thumb);
  const zoom = document.createElement("div");
  zoom.className = "minimap-zoom-controls";
  zoom.setAttribute("role", "group");
  zoom.setAttribute("aria-label", "缩略图缩放");
  const resizeBy = (distance: number) => {
    const surface = current();
    if (!surface || pointers.size || !distance) return false;
    if (controller.resizeVisibleSpanBy(surface, distance, performance.now())) options.repaint();
    return true;
  };
  const changeZoom = (distance: number) => {
    if (distance) return resizeBy(distance);
    if (!current() || pointers.size) return;
    controller.reset();
    options.repaint();
  };
  for (const [value, glyph, label] of [
    [-zoomStep, "+", "放大缩略图"],
    [zoomStep, "−", "缩小缩略图"],
    [0, "⟳", "恢复缩略图默认倍率"],
  ] as const) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = glyph;
    button.setAttribute("aria-label", label);
    button.title = label;
    button.addEventListener("click", () => changeZoom(value), { signal: options.signal });
    zoom.append(button);
  }
  element.append(progress, zoom);
  const pinchGeometry = () => {
    const [first, second] = pointers.values();
    return {
      y: (first.y + second.y) / 2 - touchOrigin!,
      distance: Math.max(1, Math.hypot(first.x - second.x, first.y - second.y)),
    };
  };
  function press(id: string, point: Point, target: EventTarget | null, capture?: () => Point["stop"]) {
    if (!(target instanceof Node) || zoom.contains(target) || pointers.has(id) || pointers.size >= 2)
      return false;
    if (
      pointers.size &&
      (point.type !== "touch" || pointers.values().next().value?.type !== "touch" || multiTouch)
    )
      return false;
    const surface = current();
    const touch = point.type === "touch" || point.type === "pen";
    const top = element.getBoundingClientRect().top;
    const y = point.y - top;
    const view = surface && controller.camera(surface, performance.now());
    if (!surface || !view) return false;
    const rail = progress.getBoundingClientRect();
    const track =
      (touch ? rail.width > 0 && point.x >= rail.left && point.x < rail.right : progress.contains(target)) ||
      (touch && y > view.height);
    if (!track && y > view.height) return false;
    const thumbRect = touch && track ? thumb.getBoundingClientRect() : undefined;
    const trackThumb =
      track &&
      (target === thumb ||
        (!!thumbRect && point.y >= thumbRect.top - 10 && point.y <= thumbRect.bottom + 10));
    if (capture) {
      point.stop = capture();
      if (!point.stop) return false;
    }
    pointers.set(id, point);
    if (pointers.size === 2) {
      multiTouch = true;
      clearNavigation();
      options.begin?.();
      frozen = Object.freeze({ ...surface, touchNavigation: true });
      const { distance, y } = pinchGeometry();
      const initial = controller.camera(frozen, performance.now());
      const anchor = initial.toPosition(Math.max(0, Math.min(initial.height, y)));
      pinch = { distance, anchor, view: initial };
      controller.pinch(frozen, initial, 1, anchor, y);
    } else {
      touchOrigin = touch ? top : undefined;
      touchLayoutWidth = touch ? innerWidth : undefined;
      if (!touch) handle.focus({ preventScroll: true });
      element.setAttribute("data-minimap-gesture", "");
      dispatchEvent(new CustomEvent("airi:minimap-gesture", { detail: { active: true } }));
      options.begin?.();
      frozen = Object.freeze({ ...surface, touchNavigation: surface.touchNavigation || touch });
      controller.down(frozen, point.x, y, performance.now(), touch, track, trackThumb);
    }
    options.repaint();
    return true;
  }
  element.addEventListener(
    "pointerdown",
    (event) => {
      if (event.pointerType === "touch" || event.button !== 0 || !event.isPrimary) return;
      const id = `pointer:${event.pointerId}`;
      const coordinates = event.pointerType === "pen" ? fixedControlContact(event) : undefined;
      const handled = press(
        id,
        { x: event.clientX, y: event.clientY, type: event.pointerType },
        event.target,
        () =>
          ownPointer(event, element, {
            kind: "control",
            capture: true,
            move: (next) => {
              const { x, y } = coordinates?.(next) ?? { x: next.clientX, y: next.clientY };
              move(id, x, y, next.movementY);
            },
            end: (up) => {
              if (!pointers.has(id)) return;
              if (up?.type === "pointerup") release(id);
              else cancel();
            },
          }),
      );
      if (handled) event.stopPropagation();
    },
    { signal: options.signal },
  );
  // A touch never changes owners when scrolling interferes with pointer capture.
  element.addEventListener(
    "touchstart",
    (event) => {
      if (event.defaultPrevented) return;
      let handled = false;
      for (const touch of event.changedTouches) {
        handled =
          press(
            `touch:${touch.identifier}`,
            { x: touch.clientX, y: touch.clientY, type: "touch", coordinates: fixedControlContact(touch) },
            touch.target,
          ) || handled;
      }
      if (handled && event.cancelable) event.preventDefault();
    },
    { signal: options.signal, passive: false },
  );
  for (const type of ["touchmove", "touchend", "touchcancel"] as const)
    element.addEventListener(
      type,
      (event) => {
        for (const touch of event.changedTouches) {
          const id = `touch:${touch.identifier}`;
          const point = pointers.get(id);
          if (!point?.coordinates) continue;
          if (type === "touchcancel") return cancel();
          if (type === "touchmove" && event.cancelable) event.preventDefault();
          // WebKit can deliver the final displacement with touchend.
          if (type === "touchmove" || !multiTouch) {
            const { x, y } = point.coordinates(touch);
            if (x !== point.x || y !== point.y) move(id, x, y, 0);
          }
          if (type === "touchend") release(id);
        }
      },
      { signal: options.signal, passive: type !== "touchmove" },
    );
  const cancelTouch = () => {
    if (touchOrigin !== undefined) cancel();
  };
  for (const type of ["blur", "pagehide"]) addEventListener(type, cancelTouch, { signal: options.signal });
  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.hidden) cancelTouch();
    },
    { signal: options.signal },
  );
  addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && !event.isComposing) cancelTouch();
    },
    { signal: options.signal, capture: true },
  );

  function move(id: string, x: number, y: number, movementY: number) {
    const point = pointers.get(id);
    if (!point || !frozen) return;
    if (touchLayoutWidth !== undefined && touchLayoutWidth !== innerWidth) return cancel();
    point.x = x;
    point.y = y;
    if (multiTouch) {
      if (pinch && pointers.size === 2) {
        const { y, distance } = pinchGeometry();
        controller.pinch(frozen, pinch.view, distance / pinch.distance, pinch.anchor, y);
        options.repaint();
      }
      return;
    }
    const before = controller.camera(frozen, performance.now());
    const center = controller.move(
      frozen,
      x,
      y - (touchOrigin ?? element.getBoundingClientRect().top),
      performance.now(),
      innerWidth,
      movementY,
    );
    const after = controller.camera(frozen, performance.now());
    // Touch moves may continue while WebKit defers animation frames. Deliver
    // the scroll intent with the input; the provider coalesces cold reads.
    if (center !== null) {
      if (touchOrigin !== undefined) {
        const fraction = controller.press?.trackFraction;
        if (fraction != null) positionThumb(fraction, frozen.height);
        options.navigate(center, false, frozen, controller.press?.track ? "track" : "map");
      } else navigate(center);
    }
    if (center !== null || before.span !== after.span || before.from !== after.from) options.repaint();
  }
  function release(id: string) {
    const point = pointers.get(id);
    if (!point || !frozen) return;
    if (touchLayoutWidth !== undefined && touchLayoutWidth !== innerWidth) return cancel();
    pointers.delete(id);
    point.stop?.();
    if (multiTouch) {
      pinch = undefined;
      if (pointers.size) return;
      controller.endPinch(current() ?? frozen, performance.now());
    } else {
      const settleTarget = touchOrigin === undefined && !controller.press?.track;
      const touchDrag = touchOrigin === undefined ? undefined : controller.press?.track ? "track" : "map";
      const surface = touchOrigin === undefined ? frozen : (current() ?? frozen);
      const track =
        controller.press?.axis === "vertical" && touchDrag === "track"
          ? controller.press.trackFraction
          : null;
      const click = controller.up(surface, performance.now());
      if (frozen.documentProgress && (track === 0 || track === 1)) {
        // Prepare the real end even if the last shard changed the scroll range.
        options.navigateEdge(track === 1, frozen);
      } else if (click !== null) navigate(click, true, settleTarget || !!touchDrag, touchDrag);
      else if (latest !== null && (settleTarget || navigationFrame)) navigate(latest, true, settleTarget);
      else clearNavigation();
    }
    finish(point.x);
  }
  function positionThumb(fraction: number, height: number) {
    const size = progressThumbHeight(height);
    thumb.style.height = size + "px";
    thumb.style.transform = `translateY(${fraction * (height - size)}px)`;
  }
  function finish(clientX?: number, cancelled = false) {
    element.removeAttribute("data-minimap-gesture");
    dispatchEvent(new CustomEvent("airi:minimap-gesture", { detail: { active: false, clientX } }));
    multiTouch = false;
    pinch = undefined;
    touchOrigin = undefined;
    touchLayoutWidth = undefined;
    frozen = null;
    options.end?.(cancelled);
    options.repaint();
  }
  function cancel() {
    const owned = [...pointers.values()];
    pointers.clear();
    for (const { stop } of owned) stop?.();
    clearNavigation();
    controller.cancel();
    if (frozen) finish(undefined, true);
  }
  element.addEventListener(
    "wheel",
    (event) => {
      if ((!event.metaKey && !event.ctrlKey) || pointers.size) return;
      const surface = current();
      if (!surface) return;
      event.preventDefault();
      event.stopPropagation();
      if (
        controller.wheel(
          surface,
          Math.max(
            0,
            Math.min(controller.camera(surface).height, event.clientY - element.getBoundingClientRect().top),
          ),
          event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? surface.height : 1),
          performance.now(),
        )
      )
        options.repaint();
    },
    { signal: options.signal, passive: false },
  );
  element.addEventListener(
    "keydown",
    (event) => {
      const surface = current();
      if (!surface) return;
      if (event.key === "Escape") {
        event.preventDefault();
        cancel();
        options.repaint();
        return;
      }
      if (["+", "=", "-", "0"].includes(event.key) && !event.ctrlKey && !event.metaKey) {
        event.preventDefault();
        changeZoom(event.key === "0" ? 0 : event.key === "-" ? zoomStep : -zoomStep);
        return;
      }
      if (
        event.target !== handle ||
        !["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.key)
      )
        return;
      event.preventDefault();
      controller.follow();
      const edge = event.key === "Home" || event.key === "End";
      if (edge && options.navigateEdge(event.key === "End", surface)) {
        clearNavigation();
        options.repaint();
        return;
      }
      navigate(
        event.key === "Home"
          ? surface.viewportHeight / 2
          : event.key === "End"
            ? surface.total - surface.viewportHeight / 2
            : surface.viewportTop +
              surface.viewportHeight / 2 +
              (event.key.endsWith("Up") ? -1 : 1) *
                (event.key.startsWith("Page") ? surface.viewportHeight : 40),
        true,
      );
      options.repaint();
    },
    { signal: options.signal },
  );
  options.signal.addEventListener(
    "abort",
    () => {
      cancel();
      clearTimeout(recenterTimer);
      progress.remove();
      zoom.remove();
    },
    { once: true },
  );
  return {
    controller,
    cancel,
    resizeBy,
    get active() {
      return pointers.size > 0;
    },
    get controlsHeight() {
      return zoom.offsetHeight;
    },
    camera(surface: ReadingSurfaceSnapshot) {
      // Rows may change under a gesture. A different rail or source width
      // changes the pointer scale itself and invalidates the frozen frame.
      const previous = frozen ?? lastSurface;
      if (
        previous &&
        (previous.provider !== surface.provider ||
          previous.sourceIdentity !== surface.sourceIdentity ||
          previous.width !== surface.width ||
          (touchLayoutWidth !== undefined && touchLayoutWidth !== innerWidth) ||
          (frozen && touchOrigin === undefined && previous.height !== surface.height) ||
          previous.sourceWidth !== surface.sourceWidth)
      ) {
        if (frozen) cancel();
        else controller.follow();
      }
      lastSurface = surface;
      const now = performance.now();
      if (controller.tick(frozen ?? surface, now) && controller.scrubbingCenter !== null)
        navigate(controller.scrubbingCenter);

      const effective = frozen
        ? {
            ...frozen,
            viewportTop: surface.viewportTop,
            total: touchOrigin === undefined ? frozen.total : surface.total,
          }
        : surface;
      const camera = controller.camera(
        multiTouch && frozen ? frozen : effective,
        now,
        matchMedia("(prefers-reduced-motion: reduce)").matches,
      );
      const delay = controller.waitToRecenter(now);
      if (delay > 0) {
        if (!recenterTimer)
          recenterTimer = window.setTimeout(() => {
            recenterTimer = 0;
            options.repaint();
          }, Math.ceil(delay));
      } else {
        clearTimeout(recenterTimer);
        recenterTimer = 0;
        if (controller.animating) options.repaint();
      }
      if (element.dataset.minimapState !== controller.state) element.dataset.minimapState = controller.state;
      if (element.dataset.minimapSpan !== String(camera.span))
        element.dataset.minimapSpan = String(camera.span);
      handle.dataset.readerSurface = surface.provider;
      if (handle.getAttribute("aria-controls") !== surface.scrollTargetId)
        handle.setAttribute("aria-controls", surface.scrollTargetId);
      handle.setAttribute("aria-valuemin", "0");
      const maximum = Math.max(0, surface.total - surface.viewportHeight);
      const top = camera.from + camera.logicalTop / camera.scale;
      // The progress rail addresses the native document, including the range
      // outside the article. Its thumb uses the same range as a track tap.
      const nativeProgress = surface.documentProgress;
      const progressMaximum = nativeProgress?.maximum ?? effective.total - effective.viewportHeight;
      const fraction = Math.min(
        1,
        Math.max(0, (nativeProgress?.position ?? top) / Math.max(1, progressMaximum)),
      );
      positionThumb(controller.press?.trackFraction ?? fraction, effective.height);
      progress.style.height = effective.height + "px";
      progress.hidden = progressMaximum <= 0;
      handle.setAttribute("aria-valuemax", String(maximum));
      const value = String(Math.max(0, Math.min(maximum, Math.round(surface.viewportTop))));
      if (handle.getAttribute("aria-valuenow") !== value) handle.setAttribute("aria-valuenow", value);
      return camera;
    },
    follow() {
      controller.follow();
      options.repaint();
    },
  };
}
export function paintMinimapHandle(handle: HTMLElement, range: HTMLElement, camera: any, offset = 0) {
  const transform = `translate3d(0,${offset + camera.handleTop}px,0)`,
    height = camera.handleHeight + "px";
  if (handle.style.transform !== transform) handle.style.transform = transform;
  if (handle.style.height !== height) handle.style.height = height;
  range.hidden = true;
  range.style.display = "none";
}
