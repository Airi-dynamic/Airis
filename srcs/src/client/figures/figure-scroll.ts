import { scrollTargetId } from "../reading/layout/scroll-target-id";

export type FigureScrollPoint = { left: number; top: number };
export type FigureScrollRange = FigureScrollPoint & {
  maximumLeft: number;
  maximumTop: number;
  width: number;
  height: number;
};
export type FigureScrollDriver = {
  read(): FigureScrollRange;
  request(point: FigureScrollPoint): void;
};
type ScrollDemand = { range?: FigureScrollRange; point?: FigureScrollPoint; handled?: boolean };
const scrollEvent = "airi:figure-scroll";

/** Native figure and reader programs may be separate delivery units. Their
 * mounted viewport owns this small synchronous coordinate interface, without
 * retaining a registry of evicted components or exposing runtime globals. */
export function configureFigureScroll(
  viewport: HTMLElement,
  driver: FigureScrollDriver,
  signal: AbortSignal,
): void {
  viewport.addEventListener(
    scrollEvent,
    (event) => {
      const demand = (event as CustomEvent<ScrollDemand>).detail;
      if (demand.point) driver.request(demand.point);
      else demand.range = driver.read();
      demand.handled = true;
    },
    { signal },
  );
}

export function figureScrollRange(viewport: HTMLElement): FigureScrollRange {
  const demand: ScrollDemand = {};
  viewport.dispatchEvent(new CustomEvent(scrollEvent, { detail: demand }));
  return (
    demand.range ?? {
      left: viewport.scrollLeft,
      top: viewport.scrollTop,
      maximumLeft: Math.max(0, viewport.scrollWidth - viewport.clientWidth),
      maximumTop: Math.max(0, viewport.scrollHeight - viewport.clientHeight),
      width: viewport.clientWidth,
      height: viewport.clientHeight,
    }
  );
}

export function scrollFigureTo(viewport: HTMLElement, point: FigureScrollPoint): void {
  const demand: ScrollDemand = { point };
  viewport.dispatchEvent(new CustomEvent(scrollEvent, { detail: demand }));
  if (!demand.handled) viewport.scrollTo({ ...point, behavior: "instant" });
}

/** One native wheel/touch band, independent of the logical figure extent.
 * The physical allowance is a working surface, never a graph-size limit.
 * Moving its origin retains the exact logical position of the native scroll. */
export class FigureScrollBand {
  extent = 1;
  viewport = 0;
  length = 1;
  origin = 0;

  get maximum(): number {
    return Math.max(0, this.extent - this.viewport);
  }

  configure(
    extent: number,
    viewport: number,
    position: number,
    length = Math.max(65536, viewport * 8),
  ): number {
    this.extent = Math.max(viewport, extent);
    this.viewport = viewport;
    this.length = Math.min(this.extent, length);
    return this.place(position);
  }

  read(native: number): number {
    return Math.max(0, Math.min(this.maximum, this.origin + native));
  }

  place(position: number): number {
    const destination = Math.max(0, Math.min(this.maximum, position)),
      room = this.length - this.viewport;
    this.origin = Math.max(0, Math.min(this.extent - this.length, Math.round(destination - room / 2)));
    return destination - this.origin;
  }

  rebase(native: number): number | undefined {
    const room = this.length - this.viewport;
    if (this.extent === this.length || (native >= room / 4 && native <= (room * 3) / 4)) return;
    const previous = this.origin,
      position = this.place(this.read(native));
    return previous === this.origin ? undefined : position;
  }
}

/** A component's native scrollbars retain wheel, keyboard and touch scrolling;
 * overlaid rails address its whole logical extent when a band is necessary. */
export class FigureScrollCamera {
  readonly horizontal = new FigureScrollBand();
  readonly vertical = new FigureScrollBand();
  private rails: { axis: "horizontal" | "vertical"; rail: HTMLElement; thumb: HTMLElement }[] = [];
  private shell?: HTMLElement;
  private railGeometry = { width: 0, height: 0, right: 0, bottom: 0, horizontal: 0, vertical: 0 };
  private requested?: FigureScrollPoint;
  private rightOcclusion = 0;

  constructor(
    readonly viewport: HTMLElement,
    private sizer: HTMLElement,
    private repaint: () => void,
    private navigate: (point: FigureScrollPoint) => void,
  ) {}

  get left(): number {
    return this.horizontal.read(this.viewport.scrollLeft);
  }
  get top(): number {
    return this.vertical.read(this.viewport.scrollTop);
  }
  get origin(): FigureScrollPoint {
    return { left: this.horizontal.origin, top: this.vertical.origin };
  }

  get width(): number {
    return Math.max(0, this.viewport.clientWidth - this.rightOcclusion);
  }

  get occlusion(): number {
    return this.rightOcclusion;
  }

  reserveRight(occlusion: number): void {
    this.rightOcclusion = occlusion;
    // End padding belongs to the native scroll range. The physical box stays
    // fixed while its unobscured content window and logical band agree.
    this.viewport.style.paddingRight = occlusion ? `${occlusion}px` : "";
  }

  configure(width: number, height: number): void {
    const left = this.left,
      top = this.top,
      physicalWidth = Math.min(Math.max(this.width, width), Math.max(65536, this.width * 8)),
      physicalHeight = Math.min(height, Math.max(65536, this.viewport.clientHeight * 8));
    // Set the real content height before reading clientHeight: a short figure
    // must remain short instead of inheriting the previous tall viewport.
    this.sizer.style.minWidth = "0";
    this.sizer.style.minHeight = "0";
    this.sizer.style.width = `${physicalWidth}px`;
    this.sizer.style.height = `${physicalHeight}px`;
    // Reserved native gutters and fractional layout units can make the real
    // scroll endpoint differ from scrollWidth-clientWidth. Read the clamped
    // endpoints in this synchronous placement, then restore before rendering.
    // They define the band mapping; no accumulated endpoint correction is used.
    this.viewport.scrollLeft = physicalWidth;
    this.viewport.scrollTop = physicalHeight;
    const maximumLeft = this.viewport.scrollLeft,
      maximumTop = this.viewport.scrollTop,
      x = this.horizontal.configure(width, physicalWidth - maximumLeft, left, physicalWidth),
      y = this.vertical.configure(height, physicalHeight - maximumTop, top, physicalHeight);
    this.viewport.scrollLeft = x;
    this.viewport.scrollTop = y;
    this.retainPoint(this.horizontal, left, this.viewport.scrollLeft);
    this.retainPoint(this.vertical, top, this.viewport.scrollTop);
    this.repaint();
    this.syncRails(true);
  }

  place(left: number, top: number): void {
    this.requested = undefined;
    const previous = this.origin;
    this.viewport.scrollLeft = this.horizontal.place(left);
    this.viewport.scrollTop = this.vertical.place(top);
    this.retainPoint(this.horizontal, left, this.viewport.scrollLeft);
    this.retainPoint(this.vertical, top, this.viewport.scrollTop);
    if (previous.left !== this.horizontal.origin || previous.top !== this.vertical.origin) {
      this.repaint();
      this.viewport.dispatchEvent(new Event("airi:figure-camera"));
    }
    this.syncRails();
  }

  acceptScroll(): void {
    const left = this.left,
      top = this.top,
      x = this.horizontal.rebase(this.viewport.scrollLeft),
      y = this.vertical.rebase(this.viewport.scrollTop);
    if (x !== undefined) this.viewport.scrollLeft = x;
    if (y !== undefined) this.viewport.scrollTop = y;
    if (x !== undefined) this.retainPoint(this.horizontal, left, this.viewport.scrollLeft);
    if (y !== undefined) this.retainPoint(this.vertical, top, this.viewport.scrollTop);
    if (x !== undefined || y !== undefined) this.repaint();
    this.syncRails();
  }

  private retainPoint(band: FigureScrollBand, logical: number, native: number): void {
    // Native scroll storage can quantize a newly centered offset. Inside a
    // movable band, its origin absorbs that conversion once so repeated
    // rebases keep the same logical point. True document endpoints stay fixed.
    if (band.origin > 0 && band.origin < band.extent - band.length)
      band.origin = Math.max(0, Math.min(band.maximum, logical)) - native;
  }

  cancelNavigation(): void {
    this.requested = undefined;
  }

  private request(point: FigureScrollPoint): void {
    this.requested = {
      left: Math.max(0, Math.min(this.horizontal.maximum, point.left)),
      top: Math.max(0, Math.min(this.vertical.maximum, point.top)),
    };
    this.navigate(this.requested);
  }

  activate(signal: AbortSignal): void {
    const position = { left: this.left, top: this.top };
    configureFigureScroll(
      this.viewport,
      {
        read: () => ({
          left: this.left,
          top: this.top,
          maximumLeft: this.horizontal.maximum,
          maximumTop: this.vertical.maximum,
          width: this.width,
          height: this.viewport.clientHeight,
        }),
        request: ({ left, top }) => this.place(left, top),
      },
      signal,
    );
    let shell = this.viewport.parentElement!;
    if (!shell.classList.contains("dg-camera")) {
      shell = document.createElement("div");
      shell.className = "dg-camera";
      this.viewport.before(shell);
      shell.append(this.viewport);
    }
    this.shell = shell;
    this.viewport.addEventListener(
      "keydown",
      (event) => {
        if (
          event.target !== this.viewport ||
          event.ctrlKey ||
          event.metaKey ||
          event.altKey ||
          !["Home", "End"].includes(event.key)
        )
          return;
        event.preventDefault();
        const end = event.key === "End";
        this.request(
          this.vertical.maximum
            ? { left: this.left, top: end ? this.vertical.maximum : 0 }
            : { left: end ? this.horizontal.maximum : 0, top: this.top },
        );
      },
      { signal },
    );
    const controls = scrollTargetId(this.viewport);
    for (const axis of ["horizontal", "vertical"] as const) {
      const rail = document.createElement("div"),
        thumb = document.createElement("div");
      rail.className = "dg-scroll-rail dg-scroll-" + axis;
      thumb.className = "dg-scroll-thumb";
      rail.setAttribute("role", "scrollbar");
      rail.setAttribute("aria-orientation", axis);
      rail.setAttribute("aria-label", axis === "horizontal" ? "横向滚动完整图形" : "纵向滚动完整图形");
      rail.setAttribute("aria-valuemin", "0");
      rail.setAttribute("aria-controls", controls);
      thumb.setAttribute("aria-hidden", "true");
      rail.append(thumb);
      shell.insertBefore(rail, this.viewport);
      this.rails.push({ axis, rail, thumb });
      const band = axis === "horizontal" ? this.horizontal : this.vertical,
        read = () =>
          axis === "horizontal" ? (this.requested?.left ?? this.left) : (this.requested?.top ?? this.top),
        move = (position: number) =>
          this.request({
            left: axis === "horizontal" ? position : (this.requested?.left ?? this.left),
            top: axis === "vertical" ? position : (this.requested?.top ?? this.top),
          });
      let drag: { pointer: number; offset: number } | undefined;
      const position = (event: PointerEvent, offset: number) => {
        const box = rail.getBoundingClientRect(),
          length = axis === "horizontal" ? box.width : box.height,
          footprint = Math.min(length, Math.max(24, (length * band.viewport) / band.extent)),
          point = axis === "horizontal" ? event.clientX - box.left : event.clientY - box.top;
        return (
          (Math.max(0, Math.min(length - footprint, point - offset)) / Math.max(1, length - footprint)) *
          band.maximum
        );
      };
      rail.addEventListener(
        "pointerdown",
        (event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          rail.focus({ preventScroll: true });
          const box = thumb.getBoundingClientRect(),
            offset =
              event.target === thumb
                ? axis === "horizontal"
                  ? event.clientX - box.left
                  : event.clientY - box.top
                : (axis === "horizontal" ? box.width : box.height) / 2;
          drag = { pointer: event.pointerId, offset };
          rail.setPointerCapture(event.pointerId);
          move(position(event, offset));
        },
        { signal },
      );
      rail.addEventListener(
        "pointermove",
        (event) => {
          if (drag?.pointer === event.pointerId) move(position(event, drag.offset));
        },
        { signal },
      );
      const finish = () => {
        drag = undefined;
      };
      rail.addEventListener("pointerup", finish, { signal });
      rail.addEventListener("pointercancel", finish, { signal });
      rail.addEventListener("lostpointercapture", finish, { signal });
      rail.addEventListener(
        "keydown",
        (event) => {
          const before = axis === "horizontal" ? "ArrowLeft" : "ArrowUp",
            after = axis === "horizontal" ? "ArrowRight" : "ArrowDown";
          let next: number;
          if (event.key === before) next = read() - 40;
          else if (event.key === after) next = read() + 40;
          else if (event.key === "PageUp") next = read() - band.viewport;
          else if (event.key === "PageDown") next = read() + band.viewport;
          else if (event.key === "Home") next = 0;
          else if (event.key === "End") next = band.maximum;
          else return;
          event.preventDefault();
          move(next);
        },
        { signal },
      );
    }
    signal.addEventListener(
      "abort",
      () => {
        for (const { rail } of this.rails) rail.remove();
        this.rails = [];
      },
      { once: true },
    );
    this.place(position.left, position.top);
    this.syncRails(true);
  }

  private syncRails(measure = false): void {
    if (measure)
      this.railGeometry = {
        width: this.width,
        height: this.viewport.clientHeight,
        right: this.viewport.offsetWidth - this.rightOcclusion,
        bottom: this.viewport.offsetHeight,
        horizontal: Math.max(8, this.viewport.offsetHeight - this.viewport.clientHeight),
        vertical: Math.max(8, this.viewport.offsetWidth - this.viewport.clientWidth),
      };
    const banded =
      this.rightOcclusion > 0 ||
      this.horizontal.extent > this.horizontal.length ||
      this.vertical.extent > this.vertical.length;
    this.shell?.classList.toggle("is-banded", banded);
    for (const { axis, rail, thumb } of this.rails) {
      const horizontal = axis === "horizontal",
        band = horizontal ? this.horizontal : this.vertical,
        length = horizontal ? this.railGeometry.width : this.railGeometry.height,
        footprint = Math.min(length, Math.max(24, (length * band.viewport) / band.extent)),
        position = horizontal ? this.left : this.top;
      rail.hidden = !banded || band.maximum === 0;
      rail.tabIndex = rail.hidden ? -1 : 0;
      rail.setAttribute("aria-valuemax", String(band.maximum));
      rail.setAttribute("aria-valuenow", String(position));
      Object.assign(
        rail.style,
        horizontal
          ? {
              left: "0",
              top: `${Math.min(this.railGeometry.height, this.railGeometry.bottom - this.railGeometry.horizontal)}px`,
              width: `${length}px`,
              height: `${this.railGeometry.horizontal}px`,
            }
          : {
              left: `${Math.min(this.railGeometry.width, this.railGeometry.right - this.railGeometry.vertical)}px`,
              top: "0",
              height: `${length}px`,
              width: `${this.railGeometry.vertical}px`,
            },
      );
      const offset = band.maximum ? ((length - footprint) * position) / band.maximum : 0;
      Object.assign(
        thumb.style,
        horizontal
          ? { width: `${footprint}px`, height: "100%", transform: `translateX(${offset}px)` }
          : { height: `${footprint}px`, width: "100%", transform: `translateY(${offset}px)` },
      );
    }
  }
}
