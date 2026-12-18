/** All distances are CSS pixels in the displayed surface, not text weights. */
const clamp = (n, a, b) => Math.max(a, Math.min(Math.max(a, b), n));
const settleDelay = 250;
const recenterDuration = 160;
const spanDoublingDistance = 80;
export const progressThumbHeight = (height) => Math.min(24, height / 2);
export function minimapCamera({
  total,
  viewportTop,
  viewportHeight,
  width,
  height,
  sourceWidth,
  span,
  from,
  nativeOnly = false,
  zoomX = 1,
}) {
  total = Math.max(1, total);
  // Short content uses only its native proportional height; filling the rail
  // would stretch glyphs and diagram shapes vertically beyond that scale.
  height = Math.min(height, (total * width) / Math.max(1, sourceWidth));
  viewportTop = clamp(viewportTop, 0, total - Math.min(viewportHeight, total));
  const nativeSpan = Math.min(total, Math.max(viewportHeight, (height * sourceWidth) / Math.max(1, width)));
  const minSpan = Math.min(total, Math.max(viewportHeight, nativeSpan / zoomX));
  // Start with native aspect ratio: the nearest view keeps glyphs and diagram
  // shapes proportional and mounts only that displayed band. Wider context is
  // an explicit horizontal zoom, remembered independently for each surface.
  // A surface without far pixels can only show the native rows mounted around
  // the reader. Zooming past that band left a sparse map of scattered rows, so
  // its widest view stays inside the runtime's far-density boundary (2.5x),
  // where native rows still cover the whole camera.
  const maxSpan = nativeOnly ? Math.min(total, nativeSpan * 2.5) : total;
  span = clamp(span ?? nativeSpan, minSpan, maxSpan);
  const scale = height / span;
  from = clamp(from ?? viewportTop + viewportHeight / 2 - span / 2, 0, total - span);
  const logicalHeight = Math.min(height, viewportHeight * scale);
  const logicalTop = (viewportTop - from) * scale;
  const handleHeight = Math.min(height, Math.max(24, logicalHeight));
  const handleTop = clamp(
    handleHeight > logicalHeight
      ? ((viewportTop - from) / Math.max(1, span - Math.min(viewportHeight, span))) * (height - handleHeight)
      : logicalTop,
    0,
    height - handleHeight,
  );
  return Object.freeze({
    total,
    viewportTop,
    from,
    to: from + span,
    span,
    scale,
    minSpan,
    nativeSpan,
    maxSpan,
    width,
    height,
    logicalTop,
    logicalHeight,
    handleTop,
    handleHeight,
    zoomX,
    toPosition: (y) => from + y / scale,
    toPixel: (y) => (y - from) * scale,
  });
}

function zoomAt(surface, view, span, anchor, y) {
  const minimum = surface.touchNavigation
    ? Math.min(surface.total, Math.max(surface.viewportHeight, view.nativeSpan / 2.5))
    : view.minSpan;
  span = clamp(span, minimum, view.maxSpan);
  const zoomX = surface.touchNavigation ? clamp((view.zoomX * view.span) / span, 1, 2.5) : view.zoomX;
  return minimapCamera({ ...surface, zoomX, span, from: anchor - (y * span) / view.height });
}

function readerCenter(surface) {
  const height = Math.min(surface.viewportHeight, surface.total);
  return clamp(surface.viewportTop, 0, surface.total - height) + height / 2;
}

// Horizontal input changes how much of the page fits vertically. Keep the
// horizontal scale and the reading position at its current pixel on the map.
function resizeVisibleSpan(surface, view, span, center) {
  span = clamp(span, view.minSpan, view.maxSpan);
  const anchorPixel = view.toPixel(center);
  return minimapCamera({
    ...surface,
    zoomX: view.zoomX,
    span,
    from: center - (anchorPixel * span) / view.height,
  });
}

/** Pure gesture state machine; one controller is shared by each live surface.
 * Resource completion cannot mutate this state. Consumers own image readiness. */
export class MinimapController {
  constructor() {
    this.span = undefined;
    this.zoomX = 1;
    this.state = "follow";
    this.press = null;
    this.held = null;
    this.zoomFrom = undefined;
    this.settleAt = 0;
    this.fit = false;
  }
  reset() {
    this.span = undefined;
    this.zoomX = 1;
    this.state = "follow";
    this.press = this.held = null;
    this.zoomFrom = undefined;
    this.settleAt = 0;
    this.fit = false;
  }
  camera(surface, now = 0, reduced = false) {
    surface = { ...surface, zoomX: this.zoomX };
    const base = minimapCamera({ ...surface, span: this.fit ? surface.total : this.span });
    if (this.press?.touch && this.press.axis === "vertical") {
      // A document drag and a native scroll share the same camera. Holding
      // the old band until its edge makes reversals and release jump.
      if (this.press.followScroll) return base;
      // The finger requests a scroll. Show the viewport that has arrived,
      // including height changes as the reader mounts the destination.
      const { span, from, viewportTop } = this.press.view;
      // Rows above the finger can be remeasured during a drag. Keep the
      // handle's offset in the picture, not the old absolute row position.
      const shift = surface.nativeOnly && !this.press.track ? base.viewportTop - viewportTop : 0;
      return minimapCamera({
        ...surface,
        span,
        from: clamp(from + shift, base.viewportTop + surface.viewportHeight - span, base.viewportTop),
      });
    }
    if (this.press)
      return minimapCamera({
        ...this.press.surface,
        viewportTop: this.press.intent - this.press.surface.viewportHeight / 2,
        span: this.press.view.span,
        from: this.press.view.from,
      });
    if (this.held) {
      const { camera, followViewport } = this.held;
      const holding = now - this.settleAt < settleDelay;
      if (holding && !followViewport) return camera;
      if (!holding) this.held.started ??= now;
      const elapsed = holding ? 0 : now - this.held.started;
      if (holding || (!reduced && elapsed < recenterDuration)) {
        const p = 1 - (1 - elapsed / recenterDuration) ** 3;
        this.state = holding ? "settle" : "recenter";
        const oldTop = followViewport ? base.viewportTop : camera.viewportTop;
        const viewportTop = oldTop + (base.viewportTop - oldTop) * p;
        const span = camera.span + (base.span - camera.span) * p;
        const from = camera.from + (base.from - camera.from) * p;
        // A pending touch scroll may arrive during the delay. Move only the map
        // and keep the actual reading viewport in view as its layout settles.
        const viewportMoved = followViewport && base.viewportTop !== camera.viewportTop;
        return minimapCamera({
          ...surface,
          viewportTop,
          span,
          from: viewportMoved ? clamp(from, viewportTop + surface.viewportHeight - span, viewportTop) : from,
        });
      }
      this.held = null;
      this.state = "follow";
    }
    return this.zoomFrom === undefined
      ? base
      : minimapCamera({ ...surface, span: base.span, from: this.zoomFrom });
  }
  down(surface, x, y, now, touch = false, track = false, trackThumb = false) {
    const view = this.camera(surface, now);
    const center = readerCenter(surface);
    const progress = touch && track ? surface.documentProgress : null;
    const padding = touch ? Math.max(0, (44 - view.handleHeight) / 2) : 0;
    const hit =
      trackThumb ||
      (!track && y >= view.handleTop - padding && y <= view.handleTop + view.handleHeight + padding);
    this.press = {
      view,
      initial: view,
      surface: { ...surface, zoomX: view.zoomX },
      touch,
      track,
      followScroll: touch && !!surface.documentProgress && (track || surface.nativeOnly),
      trackFraction: progress?.maximum ? clamp(progress.position / progress.maximum, 0, 1) : null,
      axis: null,
      intent: center,
      x,
      y,
      lastX: x,
      lastY: y,
      hit,
      moved: false,
      center,
      edgeSince: null,
      edgeDirection: 0,
      edgePressure: 0,
      extraMovement: 0,
      tickAt: now,
    };
    this.held = null;
    this.zoomFrom = undefined;
    this.state = "pressed";
    return view;
  }
  move(surface, x, y, now, screenWidth, movementY = 0) {
    const p = this.press;
    if (!p) return null;
    const dx = x - p.x,
      dy = y - p.y;
    const draggingHandle = p.touch && p.hit && Math.abs(dy) > Math.abs(dx);
    if (!p.moved && Math.hypot(dx, dy) <= (draggingHandle ? 1 : p.touch ? 6 : 4)) return null;
    p.moved = true;
    p.axis ??= !p.track && Math.abs(dx) > Math.abs(dy) * (p.touch ? 1.5 : 1) ? "horizontal" : "vertical";
    surface = p.surface;
    if (p.axis === "vertical") {
      this.state = "scrub";
      if (p.track || p.touch) {
        const viewport = Math.min(surface.viewportHeight, surface.total);
        const initial = p.initial;
        // The narrow track spans the document. On the picture itself one
        // finger moves through the displayed band at its frozen scale.
        const travel = initial.height - initial.handleHeight;
        const delta = y - p.lastY;
        let top;
        if (p.track) {
          // The progress thumb starts at the native scroll fraction. The
          // mirror can be taller or shorter than the article it represents.
          const maximum = surface.total - viewport;
          const start = p.trackFraction ?? (p.intent - viewport / 2) / Math.max(1, maximum);
          const rail = Math.max(1, surface.height - progressThumbHeight(surface.height));
          p.trackFraction = clamp(start + delta / rail, 0, 1);
          top = p.trackFraction * maximum;
        } else {
          const unitsPerPixel = travel > 0 ? (initial.span - viewport) / travel : 1 / initial.scale;
          top = clamp(p.intent - viewport / 2 + delta * unitsPerPixel, 0, surface.total - viewport);
        }
        p.lastX = x;
        p.lastY = y;
        const from = clamp(p.view.from, top + viewport - initial.span, top);
        p.intent = top + viewport / 2;
        p.view = minimapCamera({ ...surface, viewportTop: top, span: initial.span, from });
        return p.intent;
      }
      const delta = y - p.lastY;
      // At a clamped pointer position, use relative movement if the platform
      // still delivers it. Physical movement back into the rail starts fresh.
      p.extraMovement = delta ? 0 : p.extraMovement + movementY;
      p.lastX = x;
      p.lastY = y;
      p.tickAt = now;
      const viewport = Math.min(surface.viewportHeight, p.view.span),
        travel = p.view.height - p.view.handleHeight,
        position = p.hit ? p.initial.handleTop + dy : y - p.view.handleHeight / 2,
        margin = Math.min(24, travel * 0.12),
        low = p.view.from > 0 ? margin : 0,
        high = p.view.to < surface.total ? travel - margin : travel,
        offset = clamp(position, low, high);
      p.edgePressure =
        position < low && low > 0
          ? Math.min(0, position - low + p.extraMovement)
          : position > high && high < travel
            ? Math.max(0, position - high + p.extraMovement)
            : 0;
      p.intent = p.view.from + viewport / 2 + (offset / Math.max(1, travel)) * (p.view.span - viewport);
      return p.intent;
    }
    const reversed = p.edgeDirection && (x - p.lastX) * p.edgeDirection < 0;
    if (reversed) {
      p.x = p.lastX;
      p.initial = p.view;
      p.edgeSince = null;
      p.edgeDirection = 0;
    }
    const changeX = x - p.x;
    p.view = resizeVisibleSpan(
      surface,
      p.initial,
      p.initial.span * 2 ** (changeX / spanDoublingDistance),
      p.center,
    );
    // Discard overshoot at either limit. Reversal must respond to its very
    // first pixel, rather than replaying a hidden accumulated displacement.
    if (p.view.span === p.view.maxSpan || p.view.span === p.view.minSpan) {
      p.x = x;
      p.initial = p.view;
    }
    this.span = p.view.span;
    this.fit = this.span >= p.view.total;
    this.state = "zoom";
    const edge = x >= screenWidth - 12 ? 1 : x <= 12 ? -1 : 0;
    if (!reversed && edge && edge !== p.edgeDirection) {
      p.edgeDirection = edge;
      p.edgeSince = now;
    } else if (!edge) {
      p.edgeSince = null;
      p.edgeDirection = 0;
    }
    p.lastX = x;
    p.lastY = y;
    p.tickAt = now;
    // Pure horizontal movement never navigates, including a press on the track.
    return null;
  }
  tick(surface, now) {
    const p = this.press;
    if (p?.axis === "vertical" && p.edgePressure) {
      const dt = Math.min(40, Math.max(0, now - p.tickAt));
      p.tickAt = now;
      const velocity = Math.sign(p.edgePressure) * Math.min(440, 36 + Math.abs(p.edgePressure) * 5);
      const distance = (velocity * dt) / (1000 * p.view.scale);
      const from = clamp(p.view.from + distance, 0, p.view.total - p.view.span);
      const half = Math.min(p.surface.viewportHeight, p.view.total) / 2;
      const next = clamp(p.intent + distance, half, p.view.total - half);
      if (next === p.intent) return false;
      p.intent = next;
      p.view = minimapCamera({
        ...p.surface,
        viewportTop: p.intent - p.surface.viewportHeight / 2,
        span: p.view.span,
        from,
      });
      return true;
    }
    if (p?.axis !== "horizontal" || !p.edgeDirection || p.edgeSince === null || now - p.edgeSince < 120)
      return false;
    surface = p.surface;
    const dt = Math.min(40, Math.max(0, now - p.tickAt));
    p.tickAt = now;
    const next = resizeVisibleSpan(
      surface,
      p.view,
      p.view.span * 2 ** ((p.edgeDirection * dt) / 500),
      p.center,
    );
    if (next.span === p.view.span) return false;
    p.view = next;
    p.initial = p.view;
    p.x = p.lastX;
    this.span = p.view.span;
    this.fit = this.span >= p.view.total;
    this.state = "zoom";
    return true;
  }
  up(surface, now, cancel = false) {
    const p = this.press;
    if (!p) return null;
    if (p.touch || p.track) {
      const camera = this.camera(surface, now);
      this.press = null;
      this.state = "follow";
      if (!cancel && (p.moved || !p.hit) && (!p.followScroll || p.axis === "horizontal"))
        this.settle(camera, now, true);
      if (cancel || p.moved || p.hit) return null;
      surface = p.surface;
      if (p.track || p.y > p.view.height) {
        const half = Math.min(surface.viewportHeight, surface.total) / 2;
        const thumb = progressThumbHeight(surface.height);
        const fraction = clamp((p.y - thumb / 2) / Math.max(1, surface.height - thumb), 0, 1);
        return half + fraction * (surface.total - 2 * half);
      }
      return clamp(
        p.view.toPosition(p.y),
        p.view.from + surface.viewportHeight / 2,
        Math.min(surface.total, p.view.to) - surface.viewportHeight / 2,
      );
    }
    const camera = this.camera(surface, now);
    this.press = null;
    this.settle(camera, now);
    return !cancel && !p.moved && !p.hit
      ? clamp(
          p.view.toPosition(p.y),
          p.view.from + surface.viewportHeight / 2,
          Math.min(surface.total, p.view.to) - surface.viewportHeight / 2,
        )
      : null;
  }
  wheel(surface, y, delta, now) {
    const view = this.camera(surface, now),
      anchor = view.toPosition(y);
    const next = zoomAt(surface, view, view.span * 2 ** (delta / 400), anchor, y);
    if (next.span === view.span) return false;
    this.span = next.span;
    this.zoomX = next.zoomX;
    this.fit = next.span >= next.total;
    this.settle(next, now, surface.touchNavigation);
    return true;
  }
  resizeVisibleSpanBy(surface, distance, now) {
    const view = this.camera(surface, now);
    const next = resizeVisibleSpan(
      surface,
      view,
      view.span * 2 ** (distance / spanDoublingDistance),
      readerCenter(surface),
    );
    if (view.span === next.span) return false;
    this.span = next.span;
    this.fit = next.span >= next.total;
    this.settle(next, now, surface.touchNavigation);
    return true;
  }
  settle(camera, now, followViewport = false) {
    this.zoomFrom = undefined;
    this.held = { camera, followViewport, started: undefined };
    this.settleAt = now;
    this.state = "settle";
  }
  pinch(surface, initial, ratio, anchor, y) {
    const next = zoomAt(surface, initial, initial.span / ratio, anchor, clamp(y, 0, initial.height));
    this.span = next.span;
    this.zoomX = next.zoomX;
    this.fit = next.span >= next.total;
    this.press = this.held = null;
    this.zoomFrom = next.from;
    this.state = "zoom";
  }
  endPinch(surface, now) {
    if (this.zoomFrom !== undefined) this.settle(this.camera(surface, now), now, true);
  }
  cancel() {
    this.press = null;
    this.held = null;
    this.zoomFrom = undefined;
    this.state = "follow";
  }
  rebase(delta) {
    if (this.held) {
      const { camera } = this.held;
      this.held.camera = { ...camera, from: camera.from + delta, viewportTop: camera.viewportTop + delta };
    }
    if (this.zoomFrom !== undefined) this.zoomFrom += delta;
  }
  follow() {
    if (!this.press) {
      this.held = null;
      this.zoomFrom = undefined;
      this.state = "follow";
    }
  }
  get scrubbingCenter() {
    return this.press?.axis === "vertical" ? this.press.intent : null;
  }
  waitToRecenter(now) {
    return this.held ? Math.max(0, this.settleAt + settleDelay - now) : 0;
  }
  get animating() {
    const p = this.press;
    if (p?.axis === "vertical") {
      const half = Math.min(p.surface.viewportHeight, p.view.total) / 2;
      return p.edgePressure > 0 ? p.intent < p.view.total - half : p.edgePressure < 0 && p.intent > half;
    }
    return (
      !!this.held ||
      !!(
        p &&
        (p.edgeDirection > 0
          ? p.view.span < p.view.maxSpan
          : p.edgeDirection < 0 && p.view.span > p.view.minSpan)
      )
    );
  }
}
