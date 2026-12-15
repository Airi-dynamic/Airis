import { coveredMinimapSpan, type MinimapPaintCoverage } from "../../minimap/minimap-overview";
import { takeTocFocus, TocRecord } from "./toc-records";
import { TocWindow } from "./toc-window";
import { outlineKnotSize, presentOutlineKnot } from "./outline-knot";
import { preparedSidebar } from "../../minimap/minimap-prepared-sidebar";
import { outlineTrack, outlineNode, outlineEnd, type TrackRow } from "./outline-track";
import { OutlineTrackMotion, outlineMotionEase, outlineMotionDuration } from "./outline-track-motion";
import type { MinimapDecorationRow } from "../../minimap/minimap-runtime-contract";
import { notifySidebarLayout } from "../reader-surface";
export type Section = { id: string; depth: number; parent: string | null; part: string; title: string };
/** Sequential navigation owns hierarchy, independent of the browsed part and article mounting. */
export class OutlineNavigationModule {
  readonly byId: Map<string, Section>;
  readonly parents: Set<string>;
  constructor(readonly sections: Section[]) {
    this.byId = new Map(sections.map((row) => [row.id, row]));
    this.parents = new Set(sections.flatMap((row) => (row.parent ? [row.parent] : [])));
  }
  isAncestor(parent: string, child: string): boolean {
    for (let row = this.byId.get(child); row?.parent; row = this.byId.get(row.parent))
      if (row.parent === parent) return true;
    return false;
  }
  depths(): number[] {
    return this.sections.map((row) => row.depth);
  }
}

const svgElement = <K extends keyof SVGElementTagNameMap>(name: K) =>
  document.createElementNS("http://www.w3.org/2000/svg", name) as SVGElementTagNameMap[K];
const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
/** Repaints rewrite the rail's geometry each scroll frame; an unchanged SVG
 * attribute must stay untouched or it invalidates the tree's layout anyway. */
const attribute = (element: Element, name: string, value: string) => {
  if (element.getAttribute(name) !== value) element.setAttribute(name, value);
};
/** Rail, knots and DOM rows sample one clock, so a fold tween stays in lockstep across them. */
const clock = () => Number(document.timeline?.currentTime ?? performance.now());
const expandMotion = {
  duration: outlineMotionDuration,
  easing: "cubic-bezier(.32,.72,0,1)",
  progress: outlineMotionEase,
};
const collapseMotion = {
  duration: 360,
  // Linear time on the X axis, cubic deceleration on the Y axis.
  easing: "cubic-bezier(.333333,1,.666667,1)",
  progress: (time: number) => 1 - (1 - time) ** 3,
};
/** A disappearing row meets the preceding rail at its endpoint. Removing a
 * zero-length segment there leaves the connector to the next row unchanged. */
const collapsedRow = (row: TrackRow, host: TrackRow): TrackRow => ({
  ...row,
  top: outlineEnd(host),
  height: 0,
  x: outlineNode(host).x,
  alpha: 0,
  insetScale: 0,
});
type Knot = { node: SVGGElement; hole: SVGRectElement };
export type OutlineWindowRow = {
  item: HTMLElement;
  top: number;
  height: number;
  ordinal: number;
  position: number;
};
export type OutlineWindowDriver = {
  request: () => void;
  measure: (rows: { item: HTMLElement; height: number }[]) => void;
  key: (key: string, item?: HTMLElement) => void;
};

/** The host retains all searchable records; this view mounts only a bounded row window. */
export class OutlineViewport {
  private static instances = 0;
  private visible: TocRecord[] = [];
  private shown: TocRecord[] = [];
  private mounted = new Map<TocRecord, HTMLElement>();
  private readonly window = new TocWindow<TocRecord>((record, signal) => record.prepare(signal));
  private preparing: Promise<void> | null = null;
  private windowJob = Promise.resolve();
  private focusTarget: TocRecord | null = null;
  private readonly focusLifetime = new AbortController();
  private errorRow = document.createElement("li");
  async ready(): Promise<void> {
    for (;;) {
      const job = this.windowJob;
      try {
        await job;
      } catch (error) {
        if (job === this.windowJob) throw error;
      }
      if (job === this.windowJob) return;
    }
  }
  private syncMounted() {
    for (const [item, element] of this.mounted) item.apply(element, this.rowActive(item));
  }
  private heights = new WeakMap<TocRecord, number>();
  private measurements = new WeakMap<TocRecord, Map<string, number>>();
  private measurementKey = "";
  private offsets: number[] = [0];
  private indexById = new Map<string, number>();
  private order = new Map<string, number>();
  private frame = 0;
  private windowDriver?: OutlineWindowDriver;
  private windowTotal = 0;
  private windowCount = 0;
  private windowOrdinals: number[] = [];
  bindWindow(driver: OutlineWindowDriver) {
    this.windowDriver = driver;
  }
  /** The same row/rail renderer accepts an authenticated, prepared window.
   * Nothing here owns the records outside that window. */
  installWindow(rows: OutlineWindowRow[], total: number, count: number, animate = false) {
    this.window.clear();
    const previous = new Map(this.displayed);
    const oldOrder = this.order;
    const motionAllowed = !document.hidden && !reducedMotion();
    let overlaps = false;
    const samePositions =
      !animate &&
      !!this.tween &&
      rows.every(({ item, top, height }) => {
        const index = this.indexById.get(item.dataset.sectionId!);
        if (index === undefined) return true;
        overlaps = true;
        return this.offsets[index] === top && this.heights.get(this.visible[index]) === height;
      });
    // Scroll/measurement requests can install the same bounded geometry
    // while a fold is in flight. Keep its clock and the painted ghost rows.
    if (!motionAllowed || !samePositions || !overlaps) this.stopTween();
    this.windowTotal = total;
    this.windowCount = count;
    this.windowOrdinals = rows.map((row) => row.position);
    this.visible = rows.map(({ item }) => {
      const record = TocRecord.fromElement(item);
      record.leaf = item.hasAttribute("data-reader-leaf");
      record.folded = item.hasAttribute("data-section-folded");
      record.ancestor = item.classList.contains("reader-active-ancestor");
      record.ancestorFolded = item.hasAttribute("data-section-ancestor-folded");
      return record;
    });
    this.mounted = new Map(this.visible.map((record, index) => [record, rows[index].item]));
    this.offsets = rows.map((row) => row.top);
    this.offsets.push(rows.length ? rows.at(-1)!.top + rows.at(-1)!.height + 4 : 0);
    this.indexById = new Map(rows.map((row, index) => [row.item.dataset.sectionId!, index]));
    this.order = new Map(rows.map((row) => [row.item.dataset.sectionId!, row.ordinal]));
    for (const [index, row] of rows.entries()) {
      this.heights.set(this.visible[index], row.height);
      // Filtering can change the projected count/rank while retaining exactly
      // the same visible DOM rows. Their accessible coordinates still change.
      for (const [name, value] of [
        ["aria-setsize", String(count)],
        ["aria-posinset", String(row.position + 1)],
      ])
        if (row.item.getAttribute(name) !== value) row.item.setAttribute(name, value);
    }
    if (animate && previous.size && motionAllowed)
      this.startTween((id) => previous.get(id), previous, oldOrder);
    this.layoutWidth = this.nav.clientWidth;
    this.version++;
    this.update();
  }
  invalidateLayout() {
    this.heights = new WeakMap();
    this.measurements = new WeakMap();
    this.measurementKey = "";
    this.layoutWidth = 0;
    this.stopTween();
  }
  private layoutWidth = 0;
  private prepareRows() {
    const width = this.nav.clientWidth;
    if (!width || this.nav.clientHeight < 1) return;
    const rows = this.visible;
    this.layoutWidth = width;
    const pane = this.nav.closest("#pane-left"),
      root = document.documentElement;
    const key = [
      width,
      root.dataset.appearance,
      pane?.classList.contains("toc-summary-hidden"),
      pane?.classList.contains("toc-files-hidden"),
      pane?.classList.contains("toc-primary-symbols-hidden"),
      pane?.classList.contains("toc-secondary-symbols-visible"),
      pane?.hasAttribute("data-reader-search"),
    ].join("/");
    if (key !== this.measurementKey) {
      this.measurementKey = key;
      this.measurements = new WeakMap();
    }
    const cached = rows.flatMap((item) => {
      const state = this.rowMeasurementState(item),
        height = this.measurements.get(item)?.get(state);
      return height === undefined ? [] : [{ item, height, state }];
    });
    if (cached.length) this.calibrate(cached);
    const cachedSet = new Set(cached.map(({ item }) => item));
    const unknown = rows.filter((item) => !cachedSet.has(item));
    if (!unknown.length) return;
    // A font or field change invalidates live measurements, not an exact
    // delivered profile. Its current native environment is checked here.
    const prepared =
      this.windowDriver || this.nav.hasAttribute("data-reader-collection-outline")
        ? null
        : preparedSidebar("outline", this.nav);
    const saved = new Map<string, number>((prepared?.rows ?? []).map((row: any) => [row.id, row.height]));
    const known = unknown.filter(
      (item) => saved.has(item.id) && !this.rowActive(item) && !item.inheritedSources?.length,
    );
    if (known.length && this.calibrate(known.map((item) => ({ item, height: saved.get(item.id)! }))))
      this.notifyGeometry();
    // Unknown offscreen rows keep their estimates. The live window and the
    // native map's requested rows supply the same local measurements; neither
    // prepares the rest of the directory merely because its width changed.
  }
  private version = 0;
  private active = "";
  private followFrame = 0;
  private follow?: { from: number; to: number; started: number; duration: number; arrived?: () => void };
  private followTarget?: string;
  cancelFollowing = () => {
    cancelAnimationFrame(this.followFrame);
    this.followFrame = 0;
    this.follow = undefined;
    this.followTarget = undefined;
  };
  private followStep = (now: number) => {
    this.followFrame = 0;
    if (!this.follow) return;
    const { from, to, started, duration, arrived } = this.follow;
    const t = document.hidden || reducedMotion() ? 1 : Math.max(0, Math.min(1, (now - started) / duration));
    this.nav.scrollTop = from + (to - from) * t * t * (3 - 2 * t);
    if (t < 1) {
      this.followFrame = requestAnimationFrame(this.followStep);
    } else {
      this.follow = undefined;
      arrived?.();
    }
  };
  get followingScroll() {
    return !!this.follow;
  }
  scrollFollowing(to: number, arrived?: () => void, remaining?: number) {
    const from = this.nav.scrollTop;
    if (this.follow && Math.abs(this.follow.to - to) < 0.5) {
      this.follow.arrived = arrived;
      return;
    }
    if (Math.abs(from - to) < 0.5 || document.hidden || reducedMotion()) {
      cancelAnimationFrame(this.followFrame);
      this.followFrame = 0;
      this.follow = undefined;
      this.nav.scrollTop = to;
      arrived?.();
      return;
    }
    const duration = remaining ?? Math.min(1600, 440 + Math.abs(to - from) * 0.29);
    this.follow = { from, to, started: performance.now(), duration, arrived };
    this.followFrame ||= requestAnimationFrame(this.followStep);
  }
  private svg = svgElement("svg");
  private track = svgElement("path");
  private indicator = svgElement("path");
  private motion = new OutlineTrackMotion(this.indicator);
  private lastPath = "";
  private nodes = svgElement("g");
  // The rail is cut inside each knot's ring; line and ring meet as one stroke.
  private maskId = `reader-outline-gap-${++OutlineViewport.instances}`;
  private mask = svgElement("mask");
  private maskFill = svgElement("rect");
  private holes = svgElement("g");
  private knots = new Map<string, Knot>();
  private foldHover = "";
  private foldFocus = "";
  private paintFoldTarget() {
    for (const [id, knot] of this.knots)
      knot.node.classList.toggle("is-target", id === this.foldHover || id === this.foldFocus);
  }
  private makeFoldNode(row: TrackRow, existing?: SVGGElement) {
    const node = presentOutlineKnot(
      {
        ...outlineNode(row),
        leaf: !!row.leaf,
        hexagon: row.hexagon,
        folded: row.folded,
        ancestor: row.ancestor,
        active: row.id === this.active,
        alpha: row.alpha,
      },
      existing,
    );
    node.dataset.sectionId = row.id;
    return node;
  }
  /** Parents carry a full knot; leaves only fold their own body, so theirs stays small until targeted. */
  private drawFoldNodes(rows: TrackRow[]) {
    const keep = new Set(rows.map((row) => row.id));
    for (const [id, knot] of this.knots)
      if (!keep.has(id)) {
        knot.node.remove();
        knot.hole.remove();
        this.knots.delete(id);
      }
    for (const row of rows) {
      let knot = this.knots.get(row.id);
      if (!knot) {
        const hole = svgElement("rect");
        hole.setAttribute("fill", "black");
        knot = { node: this.makeFoldNode(row), hole };
        this.knots.set(row.id, knot);
        this.nodes.append(knot.node);
        this.holes.append(hole);
      } else this.makeFoldNode(row, knot.node);
      const { x, y } = outlineNode(row),
        size = outlineKnotSize(!!row.leaf);
      for (const [name, value] of [
        ["x", x - size / 2],
        ["y", y - size / 2],
        ["width", size],
        ["height", size],
      ])
        attribute(knot.hole, name as string, String(value));
      attribute(knot.hole, "fill-opacity", String(row.alpha ?? 1));
    }
    this.paintFoldTarget();
  }
  private snapshotRows: TrackRow[] = [];
  private snapshotOrigin = 0;
  snapshot() {
    return {
      version: this.version,
      scrollTop: this.nav.scrollTop,
      rows: this.snapshotRows.map((row) => ({ ...row, top: row.top + this.snapshotOrigin })),
    };
  }
  setActive(id: string) {
    if (this.active !== id) {
      this.active = id;
      this.syncMounted();
      this.schedule();
    }
  }
  private list!: HTMLElement;
  private resize?: ResizeObserver;
  private before = document.createElement("li");
  private after = document.createElement("li");
  // Fold/expand interpolates every row from where it was displayed to its new offset.
  private displayed = new Map<string, TrackRow>();
  private tween?: {
    from: (id: string) => TrackRow | undefined;
    previous: Map<string, TrackRow>;
    oldOrder: Map<string, number>;
    motion: typeof expandMotion;
    started?: number;
  };
  private tweenFrame = 0;
  private lastRange: [number, number] = [0, 0];
  private rowAnimations = new Map<HTMLElement, Animation>();
  private stopTween() {
    cancelAnimationFrame(this.tweenFrame);
    this.tweenFrame = 0;
    this.tween = undefined;
    this.cancelRowAnimations();
  }
  private startTween(
    from: (id: string) => TrackRow | undefined,
    previous: Map<string, TrackRow>,
    oldOrder: Map<string, number>,
  ) {
    const closing = this.visible.some((item) => item.folded && from(item.id)?.folded === false);
    this.tween = { from, previous, oldOrder, motion: closing ? collapseMotion : expandMotion };
  }
  private cancelRowAnimations() {
    for (const animation of this.rowAnimations.values()) animation.cancel();
    this.rowAnimations.clear();
  }
  constructor(
    private readonly nav: HTMLElement,
    items: TocRecord[],
  ) {
    this.errorRow.className = "reader-notice reader-outline-load-error";
    this.errorRow.setAttribute("role", "status");
    this.errorRow.append("目录载入失败。 ");
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "reader-notice-action";
    retry.textContent = "重试目录";
    retry.addEventListener("click", () => {
      this.window.clear();
      this.preparing = null;
      this.schedule();
    });
    this.errorRow.append(retry);
    for (const spacer of [this.before, this.after]) {
      spacer.setAttribute("role", "presentation");
      spacer.ariaHidden = "true";
      spacer.style.cssText = "height:0;margin:0;padding:0;border:0;pointer-events:none";
    }
    this.svg.classList.add("reader-outline-track");
    this.svg.setAttribute("aria-hidden", "true");
    this.track.classList.add("reader-outline-track-base");
    this.indicator.classList.add("reader-outline-track-active");
    this.mask.id = this.maskId;
    this.mask.setAttribute("maskUnits", "userSpaceOnUse");
    this.maskFill.setAttribute("fill", "white");
    this.mask.append(this.maskFill, this.holes);
    const defs = svgElement("defs");
    defs.append(this.mask);
    for (const path of [this.track, this.indicator]) path.setAttribute("mask", `url(#${this.maskId})`);
    this.svg.append(defs, this.track, this.indicator, this.nodes);
    nav.append(this.svg);
    const target = (node: EventTarget | null) =>
      node instanceof Element
        ? (node.closest<HTMLElement>(".toc-section-toggle")?.closest<HTMLElement>(".nav-item")?.dataset
            .sectionId ?? "")
        : "";
    nav.addEventListener("pointerover", (event) => {
      this.foldHover = target(event.target);
      this.paintFoldTarget();
    });
    nav.addEventListener("pointerout", (event) => {
      this.foldHover = target(event.relatedTarget);
      this.paintFoldTarget();
    });
    nav.addEventListener("focusin", (event) => {
      this.foldFocus = target(event.target);
      this.paintFoldTarget();
    });
    nav.addEventListener("focusout", (event) => {
      this.foldFocus = target(event.relatedTarget);
      this.paintFoldTarget();
    });
    this.reset(items);
    nav.tabIndex = 0;
    for (const type of ["focusin", "pointerdown"])
      document.addEventListener(
        type,
        (event) => {
          if (!(event.target instanceof Node) || !nav.contains(event.target)) this.focusTarget = null;
        },
        { signal: this.focusLifetime.signal, capture: true },
      );
    nav.style.overflowAnchor = "none";
    nav.addEventListener("scroll", () => this.schedule(), { passive: true });
    for (const event of ["wheel", "pointerdown"])
      nav.addEventListener(
        event,
        () => {
          this.focusTarget = null;
        },
        { passive: true },
      );
    for (const event of ["wheel", "pointerdown", "keydown"])
      nav.addEventListener(event, this.cancelFollowing, { passive: true });
    addEventListener(
      "pagehide",
      (event) => {
        if (!event.persisted) this.dispose();
      },
      { signal: this.focusLifetime.signal },
    );
    this.resize = new ResizeObserver(() => this.schedule());
    this.resize.observe(nav);
    this.resize.observe(this.list);
    const pane = nav.closest(".pane");
    if (pane) {
      // A touch drawer opens by removing inert. Its fixed box can retain
      // the same dimensions, so ResizeObserver alone cannot resume the rows.
      const availability = new MutationObserver(() => this.schedule());
      availability.observe(pane, { attributes: true, attributeFilter: ["inert"] });
      this.focusLifetime.signal.addEventListener("abort", () => availability.disconnect(), { once: true });
    }
    nav.addEventListener("keydown", (event) => {
      if (
        !["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key) ||
        (event.target as Element)?.closest("input,textarea")
      )
        return;
      const item = (event.target as Element)?.closest<HTMLElement>(".nav-item");
      if (this.windowDriver) {
        event.preventDefault();
        this.windowDriver.key(event.key, item ?? undefined);
        return;
      }
      const at = item ? (this.indexById.get(item.dataset.sectionId!) ?? -1) : -1;
      const next =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? this.visible.length - 1
            : Math.max(0, Math.min(this.visible.length - 1, at + (event.key === "ArrowUp" ? -1 : 1)));
      const target = this.visible[next];
      if (!target) return;
      event.preventDefault();
      this.focusTarget = target;
      this.reveal(target);
    });
  }
  dispose() {
    this.focusLifetime.abort();
    this.window.clear();
    this.preparing = null;
    this.resize?.disconnect();
    cancelAnimationFrame(this.frame);
    this.motion.dispose();
    this.cancelFollowing();
    this.stopTween();
    this.svg.remove();
  }
  reset(_items: TocRecord[]) {
    this.window.clear();
    this.preparing = null;
    const focus = takeTocFocus(this.nav);
    this.focusTarget = _items.find((item) => item.id === focus) ?? null;
    if (this.list) this.resize?.unobserve(this.list);
    this.stopTween();
    this.displayed.clear();
    this.list = this.nav.querySelector("ul")!;
    this.nav.append(this.svg);
    this.list.style.display = "flex";
    this.list.style.flexDirection = "column";
    this.resize?.observe(this.list);
    this.shown = [];
    this.mounted.clear();
    this.list.replaceChildren(this.before, this.after);
  }
  private indexAt(y: number) {
    let lo = 0,
      hi = this.visible.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.offsets[mid + 1] < y) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  private estimatedHeight() {
    return 70;
  }
  private rowActive(item: TocRecord) {
    return item.id === this.active;
  }
  private rowMeasurementState(item: TocRecord) {
    return `${this.rowActive(item)}/${item.ancestor}/${item.ancestorFolded}/${item.leaf}/${item.folded}/${!!item.inheritedSources?.length}`;
  }
  private reindex() {
    this.version++;
    this.offsets = [0];
    this.indexById = new Map();
    this.visible.forEach((item, index) => {
      this.indexById.set(item.id, index);
      this.offsets.push(this.offsets.at(-1)! + (this.heights.get(item) ?? this.estimatedHeight()) + 4);
    });
  }
  private rowOf(item: TocRecord, top: number): TrackRow {
    return {
      id: item.id,
      depth: item.depth,
      top,
      height: this.heights.get(item) ?? this.estimatedHeight(),
      folded: item.folded,
      ancestor: item.ancestor,
      leaf: item.leaf,
      hexagon: item.part === "code",
    };
  }
  refresh(items: TocRecord[]) {
    this.syncMounted();
    // Displayed places win over old offsets, so a fold during a tween starts from what is on screen.
    const animate = this.displayed.size > 0 && !document.hidden && !reducedMotion();
    const shown = new Map(this.displayed),
      oldOffsets = this.offsets,
      oldIndex = this.indexById,
      oldOrder = this.order,
      oldVisible = this.visible;
    const scroll = this.nav.scrollTop;
    const oldAnchor = this.layoutWidth === 0 ? this.indexAt(scroll) : -1;
    const from = (id: string): TrackRow | undefined => {
      const place = shown.get(id);
      if (place) return place;
      const index = oldIndex.get(id);
      if (index === undefined) return undefined;
      return this.rowOf(oldVisible[index], oldOffsets[index] + 2);
    };
    this.order = new Map(items.map((item, index) => [item.id, index]));
    this.visible = items.filter((item) => !item.hidden);
    this.reindex();
    this.prepareRows();
    // Font and field changes invalidate the heights, while the reader is
    // still looking at the same row. Keep that row as estimates replace them.
    const anchorId = oldVisible[oldAnchor]?.id;
    const anchor = anchorId === undefined ? undefined : this.indexById.get(anchorId);
    if (anchor !== undefined) this.nav.scrollTop = this.offsets[anchor] + scroll - oldOffsets[oldAnchor];
    // The tween only mounts the viewport window, regardless of total tree churn.
    const moved =
      animate &&
      ([...shown].some(([id, row]) => {
        const index = this.indexById.get(id);
        if (index === undefined) return !row.ghost;
        const next = this.rowOf(this.visible[index], this.offsets[index] + 2);
        return (
          Math.abs(next.top - row.top) > 0.5 ||
          Math.abs(next.height - row.height) > 0.5 ||
          outlineNode(next).x !== outlineNode(row).x
        );
      }) ||
        this.visible.some(
          (item, index) =>
            !oldIndex.has(item.id) && this.offsets[index] < this.nav.scrollTop + this.nav.clientHeight + 200,
        ));
    if (moved) {
      // Keep the old rows where the last paint put them while the new text
      // window loads. The replacement animation adopts this same position.
      cancelAnimationFrame(this.tweenFrame);
      this.tweenFrame = 0;
      for (const animation of this.rowAnimations.values()) animation.pause();
      this.startTween(from, shown, oldOrder);
    } else this.stopTween();
    if (this.focusTarget && !this.indexById.has(this.focusTarget.id)) this.focusTarget = null;
    this.update(this.focusTarget ? this.indexById.get(this.focusTarget.id) : undefined);
  }
  /** Mounted rows follow the rail with the same curve and start time (FLIP on transform only). */
  private animateRows() {
    const tween = this.tween;
    if (tween?.started === undefined) return;
    this.cancelRowAnimations();
    let anchor: TrackRow | undefined;
    for (const item of this.shown) {
      const index = this.indexById.get(item.id);
      if (index === undefined) continue;
      const top = this.offsets[index] + 2,
        place = tween.from(item.id);
      const start = place ? place.top : anchor ? outlineEnd(anchor) : top;
      if (place) anchor = place;
      if (Math.abs(start - top) < 0.5 && place && (place.alpha ?? 1) === 1) continue;
      const element = this.mounted.get(item);
      if (!element) continue;
      const animation = element.animate(
        place && place.alpha === undefined
          ? [{ transform: `translateY(${start - top}px)` }, { transform: "none" }]
          : [
              { transform: `translateY(${start - top}px)`, opacity: place?.alpha ?? 0 },
              { transform: "none", opacity: 1 },
            ],
        { duration: tween.motion.duration, easing: tween.motion.easing },
      );
      animation.startTime = tween.started;
      this.rowAnimations.set(element, animation);
      animation.addEventListener("finish", () => {
        if (this.rowAnimations.get(element) === animation) this.rowAnimations.delete(element);
      });
    }
  }
  /** Interpolated rows: entering rows unfold out of the row above, folded rows close into it. */
  private tweenRows(target: TrackRow[], end: number, now: number): TrackRow[] {
    const tween = this.tween!,
      t = Math.min(1, Math.max(0, (now - (tween.started ?? now)) / tween.motion.duration));
    if (t >= 1) {
      this.tween = undefined;
      return target;
    }
    const e = tween.motion.progress(t),
      lerp = (a: number, b: number) => a + (b - a) * e;
    const interpolate = (from: TrackRow, to: TrackRow): TrackRow => ({
      ...to,
      top: lerp(from.top, to.top),
      height: lerp(from.height, to.height),
      x: lerp(outlineNode(from).x, outlineNode(to).x),
      alpha: lerp(from.alpha ?? 1, to.alpha ?? 1),
      insetScale: lerp(from.insetScale ?? 1, to.insetScale ?? 1),
    });
    const rows: TrackRow[] = [];
    let anchor: TrackRow | undefined;
    for (const row of target) {
      const place = tween.from(row.id);
      const start = place ?? (anchor ? collapsedRow(row, anchor) : undefined);
      if (place) anchor = place;
      rows.push(start ? interpolate(start, row) : row);
    }
    if (!target.length) return rows;
    const low = this.order.get(target[0].id) ?? 0,
      high = end < this.visible.length ? (this.order.get(this.visible[end].id) ?? Infinity) : Infinity;
    const ghosts: TrackRow[] = [];
    const rank = (id: string) => this.order.get(id) ?? tween.oldOrder.get(id);
    for (const [id, place] of tween.previous) {
      const order = rank(id);
      if (this.indexById.has(id) || order === undefined || order <= low || order >= high) continue;
      const host = target.findLast((row) => (this.order.get(row.id) ?? -1) < order);
      if (!host) continue;
      ghosts.push(interpolate(place, { ...collapsedRow(place, host), ghost: true }));
    }
    return [...rows, ...ghosts].sort((a, b) => (rank(a.id) ?? 0) - (rank(b.id) ?? 0));
  }
  private revealTop(index: number) {
    const height = this.nav.clientHeight;
    const rowHeight = this.heights.get(this.visible[index]) ?? this.estimatedHeight();
    return Math.max(
      0,
      Math.min(
        this.nav.scrollHeight - height,
        this.offsets[index] + 2 - height / 2 + Math.min(rowHeight, height) / 2,
      ),
    );
  }
  reveal(target: TocRecord | HTMLElement, follow = false) {
    const index =
      target instanceof HTMLElement
        ? (this.indexById.get(target.dataset.sectionId ?? "") ?? -1)
        : this.visible.indexOf(target);
    if (index < 0) return;
    const to = this.revealTop(index);
    if (follow) {
      if (!this.windowDriver) this.followTarget = this.visible[index].id;
      this.scrollFollowing(to);
      this.update();
    } else {
      this.cancelFollowing();
      this.nav.scrollTop = to;
      this.update(index);
    }
  }
  range(from: number, to: number) {
    const rows = [];
    for (
      let index = this.indexAt(Math.max(0, from));
      index < this.visible.length && this.offsets[index] <= to;
      index++
    )
      rows.push({
        item: this.visible[index],
        top: this.offsets[index],
        height: this.heights.get(this.visible[index]) ?? this.estimatedHeight(),
      });
    return rows;
  }
  surface() {
    const rendered = new Map<TocRecord, { key: string; state: string }>();
    return {
      element: this.nav,
      count: () => this.visible.length,
      cancelFollowing: () => this.cancelFollowing(),
      refresh: (key: string, element: HTMLElement) => {
        const index = this.indexById.get(key);
        if (index !== undefined) this.visible[index].apply(element, key === this.active);
      },
      decoration: (
        from: number,
        to: number,
        rows: readonly MinimapDecorationRow[],
        pixels: MinimapPaintCoverage["coverage"],
      ) => this.decoration(from, to, rows, pixels),
      position: (key: string | number) => {
        const index = this.indexById.get(String(key));
        if (index === undefined) return undefined;
        return {
          top: this.offsets[index] + 2,
          height: this.heights.get(this.visible[index]) ?? this.estimatedHeight(),
        };
      },
      measure: (rows: { key: string | number; height: number }[]) => {
        const measurements = rows.flatMap(({ key, height }) => {
          const index = this.indexById.get(String(key)),
            item = index === undefined ? undefined : this.visible[index],
            saved = item && rendered.get(item);
          if (item) rendered.delete(item);
          return item && saved?.key === this.measurementKey ? [{ item, height, state: saved.state }] : [];
        });
        const changed = this.calibrate(measurements);
        if (changed) this.notifyGeometry();
        return changed;
      },
      range: (from: number, to: number) =>
        this.range(from, to).map(({ item, top, height }) => ({
          key: item.id,
          top: top + 2,
          height,
          prepare: async (signal: AbortSignal) => {
            const markup = await item.prepare(signal);
            signal.throwIfAborted();
            const measurement = { key: this.measurementKey, state: this.rowMeasurementState(item) };
            rendered.set(item, measurement);
            signal.addEventListener(
              "abort",
              () => {
                if (rendered.get(item) === measurement) rendered.delete(item);
              },
              { once: true },
            );
            return item.render(markup, this.rowActive(item));
          },
          render: () => {
            const node = this.mounted.get(item);
            if (!node) return null;
            rendered.set(item, { key: this.measurementKey, state: this.rowMeasurementState(item) });
            return node.cloneNode(true) as HTMLElement;
          },
        })),
    };
  }
  private notifyGeometry() {
    if (this.nav.hasAttribute("data-reader-collection-outline")) {
      dispatchEvent(new CustomEvent("airi:right-results-layout", { detail: { geometry: true } }));
      return;
    }
    notifySidebarLayout(this.nav.closest(".ctx-outline") ? "context" : "outline", { geometry: true });
  }
  decoration(
    from: number,
    to: number,
    prepared: readonly MinimapDecorationRow[],
    pixels: MinimapPaintCoverage["coverage"],
  ) {
    // The map owns a different finite window from the sidebar. Build its rail
    // from the same native rows already exposed as text, in their coordinates.
    const native: TrackRow[] = prepared.map(({ element, top, height }) => ({
      id: element.dataset.sectionId!,
      depth: Number(element.dataset.depth) || 1,
      top,
      height,
      folded: element.hasAttribute("data-section-folded"),
      ancestor: element.classList.contains("reader-active-ancestor"),
      leaf: element.hasAttribute("data-reader-leaf"),
    }));
    const painted = new Map(native.map((row) => [row.id, row]));
    // Prebuilt text has no live DOM fragment. Its accepted pixel coverage and
    // this directory's committed row geometry still describe the same surface.
    // A logical outline's physical window uses rebased coordinates. Only
    // its independently prepared map rows can describe that older surface.
    const pixelRows = this.windowDriver ? [] : this.range(from, to);
    for (const { item, top, height } of pixelRows) {
      if (painted.has(item.id)) continue;
      const start = Math.max(from, top + 2),
        end = Math.min(to, top + 2 + height);
      if (end > start && coveredMinimapSpan({ from: start, to: end }, pixels) >= end - start)
        painted.set(item.id, { ...this.rowOf(item, top + 2), height });
    }
    const rows = [...painted.values()].sort((a, b) => a.top - b.top);
    if (!rows.length) return null;
    for (let index = 1; index < rows.length; index++) {
      const previous = rows[index - 1];
      rows[index].breakBefore = rows[index].top > previous.top + previous.height + 4;
    }
    const result = outlineTrack(rows),
      svg = this.svg.cloneNode(false) as SVGSVGElement;
    svg.style.top = "0";
    svg.style.height = rows.reduce((end, row) => Math.max(end, row.top + row.height), to) + "px";
    // Keep the native knot cut-outs. Removing the mask draws the rail through
    // every square junction and changes the directory's visual language.
    const mask = this.mask.cloneNode(false) as SVGMaskElement,
      fill = this.maskFill.cloneNode(false) as SVGRectElement;
    mask.id = this.maskId + "-preview";
    for (const [name, value] of [
      ["x", "-20"],
      ["y", String(Math.max(0, from) - 40)],
      ["width", "140"],
      ["height", String(to - Math.max(0, from) + 80)],
    ]) {
      mask.setAttribute(name, value);
      fill.setAttribute(name, value);
    }
    mask.append(fill);
    for (const row of rows) {
      const { x, y } = outlineNode(row),
        size = outlineKnotSize(!!row.leaf),
        hole = svgElement("rect");
      for (const [name, value] of [
        ["x", x - size / 2],
        ["y", y - size / 2],
        ["width", size],
        ["height", size],
      ])
        hole.setAttribute(name as string, String(value));
      hole.setAttribute("fill", "black");
      hole.setAttribute("fill-opacity", String(row.alpha ?? 1));
      mask.append(hole);
    }
    const defs = svgElement("defs");
    defs.append(mask);
    svg.append(defs);
    const track = this.track.cloneNode(false) as SVGPathElement;
    track.setAttribute("mask", `url(#${mask.id})`);
    track.setAttribute("d", result.d);
    svg.append(track);
    const activeRow = rows.find((row) => row.id === this.active) ?? rows.findLast((row) => row.ancestor);
    if (activeRow) {
      const indicator = this.indicator.cloneNode(false) as SVGPathElement;
      indicator.setAttribute("mask", `url(#${mask.id})`);
      indicator.setAttribute("d", outlineTrack([activeRow]).d);
      indicator.style.strokeDasharray = "none";
      indicator.style.strokeDashoffset = "0";
      indicator.style.opacity = "1";
      svg.append(indicator);
    }
    const nodes = this.nodes.cloneNode(false) as SVGGElement;
    for (const row of rows) nodes.append(this.makeFoldNode(row));
    svg.append(nodes);
    return svg;
  }
  calibrate(rows: { item: TocRecord; height: number; state?: string }[]) {
    if (this.windowDriver) {
      this.windowDriver.measure(
        rows.flatMap(({ item, height }) => {
          const element = this.mounted.get(item);
          return element ? [{ item: element, height }] : [];
        }),
      );
      return false;
    }
    const scroll = this.nav.scrollTop,
      anchor = this.indexAt(scroll),
      before = this.offsets[anchor] ?? 0;
    const atEnd = scroll > 0 && scroll + this.nav.clientHeight >= this.nav.scrollHeight - 8;
    let changed = false;
    for (const { item, height, state = this.rowMeasurementState(item) } of rows)
      if (height > 0) {
        let states = this.measurements.get(item);
        if (!states) this.measurements.set(item, (states = new Map()));
        states.set(state, height);
        if (state !== this.rowMeasurementState(item)) continue;
        if (Math.abs((this.heights.get(item) ?? this.estimatedHeight()) - height) > 0.5) changed = true;
        this.heights.set(item, height);
      }
    if (!changed) return false;
    this.reindex();
    this.nav.scrollTop = atEnd
      ? this.offsets.at(-1)!
      : Math.max(0, scroll + (this.offsets[anchor] ?? 0) - before);
    this.schedule();
    return true;
  }
  private schedule() {
    if (!this.frame)
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        this.update();
      });
  }
  private measureShownRows() {
    return this.calibrate(
      this.shown.flatMap((item) => {
        const element = this.mounted.get(item);
        return !item.hidden && element?.isConnected
          ? [{ item, height: element.getBoundingClientRect().height }]
          : [];
      }),
    );
  }
  private update(ensure?: number) {
    const height = this.nav.clientHeight;
    if (height < 1 || this.nav.closest<HTMLElement>(".pane")?.inert) {
      this.preparing = null;
      this.window.clear();
      this.windowJob = Promise.resolve();
      this.nav.removeAttribute("aria-busy");
      return;
    }
    if (this.windowDriver) this.windowDriver.request();
    else if (this.nav.clientWidth !== this.layoutWidth) this.prepareRows();
    const scroll = this.nav.scrollTop;
    const atEnd = !this.windowDriver && scroll > 0 && scroll + height >= this.nav.scrollHeight - 8;
    let changed = false;
    // Only mounted rows are measured; no full-outline layout is forced.
    let geometryChanged = this.measureShownRows();
    // The focused section may have been estimated when the follow operation
    // began. Keep its measured row centered as neighboring rows mount.
    const followed = this.followTarget && this.indexById.get(this.followTarget);
    if (typeof followed === "number") {
      const to = this.revealTop(followed);
      const remaining =
        this.follow && Math.max(200, this.follow.started + this.follow.duration - performance.now());
      this.scrollFollowing(to, undefined, remaining);
    }
    let start = this.indexAt(Math.max(0, this.nav.scrollTop - 200));
    let end = Math.min(this.visible.length, this.indexAt(this.nav.scrollTop + height + 200) + 1);
    if (this.windowDriver) {
      start = 0;
      end = this.visible.length;
    }
    if (ensure !== undefined && !this.windowDriver) {
      start = Math.max(0, ensure - 6);
      end = Math.min(this.visible.length, ensure + Math.ceil(height / 40) + 6);
    }
    const next = this.visible.slice(start, end);
    const job = this.windowDriver ? Promise.resolve() : this.window.request(next);
    this.windowJob = job;
    if (!this.windowDriver && !this.window.available(next)) {
      this.nav.setAttribute("aria-busy", "true");
      if (this.preparing !== job) {
        this.preparing = job;
        job.then(
          () => {
            if (this.preparing !== job) return;
            this.preparing = null;
            this.update(this.focusTarget ? this.indexById.get(this.focusTarget.id) : undefined);
          },
          (error) => {
            if (this.preparing !== job || error?.name === "AbortError") return;
            this.stopTween();
            this.nav.removeAttribute("aria-busy");
            this.shown = [];
            this.mounted.clear();
            this.before.style.height = `${this.offsets[start] ?? 0}px`;
            this.after.style.height = `${Math.max(0, this.offsets.at(-1)! - (this.offsets[end] ?? 0))}px`;
            this.errorRow.style.minHeight = `${(this.offsets[end] ?? 0) - (this.offsets[start] ?? 0)}px`;
            this.list.replaceChildren(this.before, this.errorRow, this.after);
          },
        );
      }
      if (this.tween?.started !== undefined || !this.tween)
        this.drawTrack(Math.max(0, start - 1), Math.min(this.visible.length, end + 1));
      return;
    }
    this.nav.removeAttribute("aria-busy");
    const sizeSpacers = () => {
      this.before.style.height = `${this.offsets[start] ?? 0}px`;
      this.after.style.height = `${Math.max(0, (this.windowDriver ? this.windowTotal : this.offsets.at(-1)!) - (this.offsets[end] ?? 0))}px`;
    };
    sizeSpacers();
    if (next.length !== this.shown.length || next.some((item, index) => item !== this.shown[index])) {
      const focused = document.activeElement as HTMLElement | null;
      const selection = getSelection();
      if (
        ensure === undefined &&
        selection &&
        !selection.isCollapsed &&
        selection.anchorNode &&
        this.nav.contains(selection.anchorNode)
      )
        return;
      const mounted = new Map(
        next.map((item) => [
          item,
          this.mounted.get(item) ?? item.render(this.window.get(item)!, this.rowActive(item)),
        ]),
      );
      this.mounted = mounted;
      this.list.replaceChildren(this.before, ...mounted.values(), this.after);
      next.forEach((item, index) => {
        const element = mounted.get(item)!;
        element.setAttribute(
          "aria-setsize",
          String(this.windowDriver ? this.windowCount : this.visible.length),
        );
        element.setAttribute(
          "aria-posinset",
          String(this.windowDriver ? this.windowOrdinals[start + index] + 1 : start + index + 1),
        );
      });
      if (focused?.isConnected && this.nav.contains(focused)) focused.focus({ preventScroll: true });
      this.shown = next;
      changed = true;
      // Newly mounted labels can wrap differently from their estimates. Give
      // their actual heights to the SVG and the DOM animation in this frame.
      if (this.tween && !this.windowDriver && this.measureShownRows()) {
        geometryChanged = true;
        sizeSpacers();
      }
      dispatchEvent(new CustomEvent("airi:outline-window", { detail: { root: this.list } }));
    }
    if (this.focusTarget) {
      const element = this.mounted.get(this.focusTarget);
      if (element) {
        this.focusTarget = null;
        element.querySelector<HTMLElement>(":scope > a")?.focus({ preventScroll: true });
      }
    }
    if (this.tween?.started !== undefined && geometryChanged) {
      const { from, oldOrder, motion } = this.tween,
        previous = this.displayed;
      this.stopTween();
      this.tween = { from: (id) => previous.get(id) ?? from(id), previous, oldOrder, motion };
    }
    if (this.tween && this.tween.started === undefined) {
      this.tween.started = clock();
      this.animateRows();
    }
    this.drawTrack(Math.max(0, start - 1), Math.min(this.visible.length, end + 1));
    // Local row-height calibration must not pull a reader back off the end.
    if (atEnd && ensure === undefined && typeof followed !== "number")
      this.nav.scrollTop = this.nav.scrollHeight;
    if (changed) this.schedule();
    // Window recycling does not change the full row model or its pixels.
    if (geometryChanged) this.notifyGeometry();
  }
  /** Rebuilds the bounded rail from (possibly interpolated) rows; reads no layout. */
  private drawTrack(start: number, end: number, now = clock()) {
    cancelAnimationFrame(this.tweenFrame);
    this.tweenFrame = 0;
    this.lastRange = [start, end];
    const target = this.visible
      .slice(start, end)
      .map((item, index) => this.rowOf(item, (this.offsets[start + index] ?? 0) + 2));
    const rows = this.tween ? this.tweenRows(target, end, now) : target;
    const origin = Math.min(this.offsets[start] ?? 0, ...rows.map((row) => row.top - 2));
    this.snapshotOrigin = origin;
    this.snapshotRows = rows.map((row) => ({ ...row, top: row.top - origin }));
    this.displayed = new Map(rows.map((row) => [row.id, row]));
    this.drawFoldNodes(this.snapshotRows);
    const result = outlineTrack(this.snapshotRows),
      height = Math.max(0, ...this.snapshotRows.map((row) => row.top + row.height)) + 4;
    this.svg.style.top = origin + "px";
    this.svg.style.height = height + "px";
    for (const [name, value] of [
      ["x", "-20"],
      ["y", "-40"],
      ["width", "140"],
      ["height", String(height + 80)],
    ]) {
      attribute(this.mask, name, value);
      attribute(this.maskFill, name, value);
    }
    const pathChanged = result.d !== this.lastPath;
    if (pathChanged) {
      this.track.setAttribute("d", result.d);
      this.lastPath = result.d;
    }
    let index = this.snapshotRows.findIndex((row) => row.id === this.active && !row.ghost);
    if (index < 0) index = this.snapshotRows.findLastIndex((row) => row.ancestor && !row.ghost);
    const row = this.snapshotRows[index];
    this.motion.update(result, row?.id ?? "", row ? (this.indexById.get(row.id) ?? -1) : -1);
    if (this.tween)
      this.tweenFrame = requestAnimationFrame((frame) => {
        this.tweenFrame = 0;
        this.drawTrack(...this.lastRange, frame);
      });
  }
}
