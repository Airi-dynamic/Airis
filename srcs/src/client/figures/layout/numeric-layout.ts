/** Numeric DSLs retain exact axis positions while measuring their annotations. */
import { observeDeferredVisualLayouts, partitionVisualLayouts } from "../../reading/layout/deferred-layout";
import { createDslTextMeasurement, type DslTextMeasurement } from "../measurement/dsl-text-measurement";
import { measureSuffixRows } from "./suffix-text-layout";
import { waitForLayoutFonts, observeLayoutTypography } from "../../reading/layout/layout-font-readiness";
import { settleLayout } from "../../reader/presence";
type Interval = { left: number; right: number };
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const fits = (rows: Interval[], left: number, width: number, gap = 12) =>
  rows.every((r) => left + width + gap <= r.left || left >= r.right + gap);

function layoutGauge(block: HTMLElement): void {
  const body = block.querySelector<HTMLElement>(".gg-body");
  if (!body) return;
  if (!body.clientWidth) return;
  const measurement = numericTextMeasurement();
  if (!measurement) return;
  const rows = [...body.querySelectorAll<HTMLElement>(".gg-description")].flatMap((host) => {
    const primary = host.querySelector<HTMLElement>(":scope > .gg-item-label");
    return primary
      ? [
          {
            host,
            primary,
            fields: [
              host.querySelector<HTMLElement>(":scope > .gg-name"),
              host.querySelector<HTMLElement>(":scope > .gg-sub"),
            ],
            group: host,
          },
        ]
      : [];
  });
  const suffixes = measureSuffixRows(rows, measurement, block.clientWidth);
  suffixes.apply();
  let suffixWidth = 0;
  for (const value of suffixes.widths) suffixWidth = Math.max(suffixWidth, value);
  body.style.minWidth = `${suffixWidth + 24}px`;
  const width = body.clientWidth;
  const cards = [...body.querySelectorAll<HTMLElement>(".gg-card")];
  const marks = new Map(
    [...body.querySelectorAll<HTMLElement>(".gg-item")].map((e) => [e.dataset.ggKey!, e]),
  );
  for (const card of cards) {
    card.style.minHeight = "0";
    card.style.width = "max-content";
    card.style.maxWidth = `${Math.min(360, Math.max(240, width * 0.23))}px`;
  }
  const sizes = cards.map((card) => ({
    card,
    width: Math.ceil(card.offsetWidth),
    height: Math.ceil(card.offsetHeight),
    pos: (Number(marks.get(card.dataset.ggKey!)?.dataset.ggPos ?? 0) / 100) * width,
  }));
  const lanes: Interval[][] = [];
  const laneHeights: number[] = [];
  const assigned: Array<{
    card: HTMLElement;
    width: number;
    height: number;
    pos: number;
    lane: number;
    left: number;
  }> = [];
  for (const item of [...sizes].sort((a, b) => a.pos - b.pos)) {
    let best: { lane: number; left: number; score: number } | null = null;
    for (let lane = 0; lane <= lanes.length; lane++) {
      // Horizontal displacement is nonnegative. Later lanes cannot improve
      // this exact cost, and a tie retains the original earlier candidate.
      if (best && best.score <= lane * 80) break;
      const intervals = lanes[lane] ?? [];
      const positions = [
        clamp(item.pos - item.width / 2, 0, width - item.width),
        ...intervals.flatMap((r) => [
          clamp(r.right + 12, 0, width - item.width),
          clamp(r.left - 12 - item.width, 0, width - item.width),
        ]),
      ];
      for (const left of positions) {
        if (!fits(intervals, left, item.width)) continue;
        const score = Math.abs(left + item.width / 2 - item.pos) + lane * 80;
        if (!best || score < best.score) best = { lane, left, score };
      }
    }
    if (!best) continue;
    (lanes[best.lane] ??= []).push({ left: best.left, right: best.left + item.width });
    laneHeights[best.lane] = Math.max(laneHeights[best.lane] ?? 0, item.height + 16);
    assigned.push({ ...item, ...best });
  }
  let laneEnd = 0;
  const laneY = laneHeights.map((height) => {
    const y = laneEnd;
    laneEnd += height;
    return y;
  });
  const axisY = laneEnd + 8;
  body.style.setProperty("--gg-axis-y", `${axisY}px`);
  for (const mark of marks.values()) mark.style.setProperty("--gg-axis-y", `${axisY}px`);
  for (const item of assigned) {
    item.card.style.left = `${item.left}px`;
    item.card.style.top = `${laneY[item.lane]}px`;
    const line = body.querySelector<SVGLineElement>(
      `.gg-leaders [data-gg-key="${CSS.escape(item.card.dataset.ggKey!)}"]`,
    );
    line?.setAttribute("x1", String(item.pos));
    line?.setAttribute("y1", String(axisY));
    line?.setAttribute("x2", String(item.left + item.width / 2));
    line?.setAttribute("y2", String(laneY[item.lane] + item.height));
  }
  const spans = [...body.querySelectorAll<HTMLElement>(".gg-span")].flatMap((span) => {
    const label = span.querySelector<HTMLElement>(":scope > b");
    return label ? [{ span, label }] : [];
  });
  // Set every final wrapping constraint before reading native label boxes.
  // Absolute placement below does not change these widths or heights.
  for (const { label } of spans) {
    label.style.width = "max-content";
    label.style.maxWidth = `${Math.min(360, width)}px`;
  }
  const spanRows: Interval[][] = [];
  const spanHeights: number[] = [];
  const spanItems: Array<{ span: HTMLElement; label: HTMLElement; lane: number; offset: number }> = [];
  for (const { span, label } of spans) {
    const a = (Number(span.dataset.ggA) / 100) * width,
      b = (Number(span.dataset.ggB) / 100) * width;
    const labelWidth = label.offsetWidth;
    const left = clamp((a + b - labelWidth) / 2, 0, width - labelWidth);
    let lane = spanRows.findIndex((rows) => fits(rows, left, labelWidth));
    if (lane < 0) {
      lane = spanRows.length;
      spanRows.push([]);
    }
    spanRows[lane].push({ left, right: left + labelWidth });
    const height = label.offsetHeight + 16;
    spanHeights[lane] = Math.max(spanHeights[lane] ?? 0, height + 10);
    spanItems.push({ span, label, lane, offset: left - a });
  }
  const spanY = axisY + 28;
  let spanEnd = 0;
  const spanOffsets = spanHeights.map((height) => {
    const y = spanEnd;
    spanEnd += height;
    return y;
  });
  for (const item of spanItems) {
    item.label.style.left = `${item.offset}px`;
    item.span.style.top = `${spanY + spanOffsets[item.lane]}px`;
  }
  const height = spanY + spanEnd + 12;
  body.style.height = `${height}px`;
  body.querySelector(".gg-leaders")?.setAttribute("viewBox", `0 0 ${width} ${height}`);
}

let byteMeasurement: DslTextMeasurement | null = null;
function numericTextMeasurement(): DslTextMeasurement | null {
  if (!byteMeasurement) {
    const context = document.createElement("canvas").getContext("2d");
    if (context) byteMeasurement = createDslTextMeasurement(context);
  }
  return byteMeasurement;
}
function layoutBytes(group: HTMLElement): void {
  const strip = group.querySelector<HTMLElement>(".bl-strip");
  if (!strip) return;
  const measurement = numericTextMeasurement();
  if (!measurement) return;
  const probe = document.createElement("span");
  const sizes = [...strip.querySelectorAll<HTMLElement>(".bl-seg")].map((field) => {
    const name = field.querySelector<HTMLElement>(".bl-seg-name"),
      nameStyle = name ? getComputedStyle(name) : null;
    let nameAtom = 0;
    if (name && nameStyle)
      for (const word of (name.textContent ?? "").matchAll(/[^\s\u3400-\u9fff]+/gu)) {
        probe.textContent = word[0];
        nameAtom = Math.max(nameAtom, measurement.textWidth(probe, nameStyle));
      }
    let width = Math.max(
      128,
      name ? Math.max(Math.min(320, measurement.textWidth(name) + 18), nameAtom + 18) : 0,
    );
    for (const atom of field.querySelectorAll<HTMLElement>(".code-sem-symbol,.xt-code,code.xt-tick"))
      width = Math.max(width, measurement.textWidth(atom) + 18);
    const indices = field.querySelector<HTMLElement>(".bl-byte-indices")!;
    width = Math.max(
      width,
      [...indices.children].reduce((sum, index) => sum + measurement.textWidth(index as HTMLElement), 24),
    );
    return { field, width: Math.ceil(width) };
  });
  let minimum = 2;
  for (const { field, width } of sizes) {
    field.style.minWidth = `${width}px`;
    minimum = Math.max(minimum, width);
  }
  strip.style.minWidth = `${minimum}px`;
  const map = strip.closest<HTMLElement>(".bl-register-map");
  if (map) {
    map.style.minWidth = `${minimum}px`;
  }
}

/** Each callout lane contains disjoint intervals ordered by their left edge.
 * Only the neighbours of an insertion can overlap it; completed placements
 * keep the original first available lane without scanning its entire history. */
function calloutInsertion(row: Interval[], left: number, width: number): number {
  let first = 0,
    last = row.length;
  while (first < last) {
    const middle = first + Math.floor((last - first) / 2);
    if (row[middle].left < left) first = middle + 1;
    else last = middle;
  }
  if (
    (first && left < row[first - 1].right + 8) ||
    (first < row.length && left + width + 8 > row[first].left)
  )
    return -1;
  return first;
}

/** Boundary pairs retain left/right ownership. Their annotation lanes may
 * rise above a narrow division; the stem still lands on its actual seam. */
function layoutBoundaryIndices(map: HTMLElement, strip: HTMLElement): void {
  const band = map.querySelector<HTMLElement>(".bl-index-band");
  if (!band) return;
  const markers = [...band.querySelectorAll<HTMLElement>(".bl-index-boundary")],
    segments = [...strip.querySelectorAll<HTMLElement>(".bl-seg,.bl-bit-seg")],
    widths = markers.map((marker) => ({
      marker,
      before: marker.querySelector<HTMLElement>(".bl-index-before")?.offsetWidth ?? 0,
      after: marker.querySelector<HTMLElement>(".bl-index-after")?.offsetWidth ?? 0,
    }));
  map.style.setProperty(
    "--bl-index-min",
    `${Math.max(0, ...widths.map((item) => item.before + item.after + 16))}px`,
  );
  const rect = strip.getBoundingClientRect(),
    edges = [
      0,
      ...segments.map(
        (segment) =>
          segment.getBoundingClientRect().right -
          rect.left -
          (parseFloat(getComputedStyle(segment).borderRightWidth) || 0) / 2,
      ),
    ],
    step = Math.ceil(Math.max(0, ...markers.map((marker) => marker.offsetHeight))) + 6,
    lanes: Interval[][] = [],
    placements = widths.map(({ marker, before, after }, ordinal) => {
      const edge = edges[ordinal],
        anchor = clamp(edge, before ? before + 4 : 0, rect.width - (after ? after + 4 : 0)),
        left = anchor - (before ? before + 4 : 0),
        width = (before ? before + 4 : 0) + (after ? after + 4 : 0);
      let lane = 0,
        insertion = 0;
      for (; lane < lanes.length; lane++) {
        insertion = calloutInsertion(lanes[lane], left, width);
        if (insertion >= 0) break;
      }
      if (lane === lanes.length) {
        lanes.push([]);
        insertion = 0;
      }
      lanes[lane].splice(insertion, 0, { left, right: left + width });
      return { marker, edge, anchor, lane };
    }),
    height = 12 + Math.max(1, lanes.length) * step;
  band.style.height = `${height}px`;
  band.style.width = `${rect.width}px`;
  const svg = band.querySelector<SVGSVGElement>(".bl-index-leaders")!;
  svg.setAttribute("viewBox", `0 0 ${rect.width} ${height}`);
  const paths = svg.querySelectorAll("path");
  placements.forEach(({ marker, edge, anchor, lane }, ordinal) => {
    marker.style.left = `${anchor}px`;
    marker.style.bottom = `${8 + lane * step}px`;
    const y = height - 8 - lane * step + 2;
    paths[ordinal]?.setAttribute(
      "d",
      ordinal === 0 || ordinal === placements.length - 1
        ? ""
        : Math.abs(anchor - edge) < 0.5
          ? `M${edge} ${y}V${height}`
          : `M${anchor} ${y}V${height - 4}H${edge}V${height}`,
    );
  });
}

function layoutBits(layout: HTMLElement): void {
  const canvas = layout.querySelector<HTMLElement>(".bl-bit-canvas"),
    map = layout.querySelector<HTMLElement>(".bl-bit-map"),
    strip = layout.querySelector<HTMLElement>(".bl-bit-strip");
  if (!canvas || !map || !strip || !canvas.clientWidth) return;
  const bits = Number(getComputedStyle(layout).getPropertyValue("--bl-word-bits")) || 0;
  if (!bits) return;
  const font = parseFloat(getComputedStyle(layout).fontSize) || 17,
    factor = font / 17,
    canvasStyle = getComputedStyle(canvas),
    available =
      canvas.clientWidth -
      (parseFloat(canvasStyle.paddingLeft) || 0) -
      (parseFloat(canvasStyle.paddingRight) || 0);
  // The overview remains proportional without manufacturing a 14px cell for
  // every bit of a very large word. Native width decides annotation placement.
  map.style.width = `${Math.ceil(Math.min(1600 * factor, Math.max(Math.min(available, 480 * factor), bits * 14 * factor)))}px`;
  layoutBoundaryIndices(map, strip);
  const stripRect = strip.getBoundingClientRect();
  const segments = [...strip.querySelectorAll<HTMLElement>(".bl-bit-seg")];
  for (const segment of segments) segment.classList.remove("is-narrow");
  const plans = segments.map((field) => {
    const name = field.querySelector<HTMLElement>(".bl-bit-name")!,
      lineHeight = parseFloat(getComputedStyle(name).lineHeight);
    // A label can use a second line inside its field. Use a leader when
    // the actual rendered label needs more room than the strip provides.
    return {
      field,
      narrow: name.scrollWidth > name.clientWidth || name.offsetHeight > Math.ceil(2 * lineHeight),
    };
  });
  for (const { field, narrow } of plans) field.classList.toggle("is-narrow", narrow);
  const fields = plans
    .filter(({ narrow }) => narrow)
    .map(({ field }) => ({
      field,
      label: field.querySelector<HTMLElement>(".bl-bit-callout")!,
    }));
  const maximum = `${Math.min(360 * factor, stripRect.width)}px`;
  for (const { label } of fields) label.style.maxWidth = maximum;
  const widths = fields.map(({ field, label }) => {
    const rect = field.getBoundingClientRect();
    return {
      field,
      label,
      width: label.offsetWidth,
      height: label.offsetHeight,
      center: rect.left - stripRect.left + rect.width / 2,
    };
  });
  let step = 20;
  for (const item of widths) step = Math.max(step, item.height + 8);
  const lanes: Interval[][] = [];
  for (const { field, label, width, center } of widths) {
    const left = clamp(center - width / 2, 0, stripRect.width - width);
    let level = 0,
      insertion = 0;
    for (; level < lanes.length; level++) {
      insertion = calloutInsertion(lanes[level], left, width);
      if (insertion >= 0) break;
    }
    if (level === lanes.length) {
      lanes.push([]);
      insertion = 0;
    }
    lanes[level].splice(insertion, 0, { left, right: left + width });
    field.style.setProperty("--bl-callout-shift", `${left + width / 2 - center}px`);
    field.style.setProperty("--bl-callout-level", String(level));
    label.style.width = "max-content";
  }
  canvas.style.setProperty("--bl-callout-step", `${step}px`);
  canvas.style.setProperty("--bl-callout-space", `${12 + lanes.length * step}px`);
}

class NumericController {
  private observer: ResizeObserver | null;
  private frame = 0;
  private width = -1;
  private typographyDirty = false;
  private visible = false;
  constructor(readonly block: HTMLElement) {
    this.observer = (window as any).__airiReadingStaticCapture
      ? null
      : new ResizeObserver(() => {
          const width = block.clientWidth;
          if (width === this.width) return;
          this.width = width;
          this.schedule();
        });
    this.observer?.observe(block);
    numericVisibility?.observe(block);
    this.layout();
  }
  setVisible(visible: boolean) {
    this.visible = visible;
    if (visible && this.typographyDirty) this.schedule();
  }
  typographyChanged(transaction = false) {
    this.typographyDirty = true;
    if (!this.visible) return;
    if (transaction) {
      cancelAnimationFrame(this.frame);
      this.frame = 0;
      this.layout();
    } else this.schedule();
  }
  private schedule() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.layout();
    });
  }
  layout() {
    if (!this.block.isConnected) return;
    if (this.block.matches(".gauge")) layoutGauge(this.block);
    else if (this.block.matches(".bl-group")) layoutBytes(this.block);
    else layoutBits(this.block);
    this.typographyDirty = false;
    this.block.dataset.numericLayoutReady = "true";
    settleLayout(this.block);
    this.block.dispatchEvent(new CustomEvent("airi:numeric-layout-ready", { bubbles: true }));
  }
  destroy() {
    this.observer?.disconnect();
    numericVisibility?.unobserve(this.block);
    cancelAnimationFrame(this.frame);
  }
}
const controllers = new WeakMap<HTMLElement, NumericController>();
const active = new Set<NumericController>();
const deferredObservers = new WeakMap<ParentNode, IntersectionObserver>();
const numericLifetime = new AbortController();
const numericVisibility =
  typeof IntersectionObserver === "undefined"
    ? null
    : new IntersectionObserver(
        (entries) => {
          for (const entry of entries)
            controllers.get(entry.target as HTMLElement)?.setVisible(entry.isIntersecting);
        },
        { rootMargin: "160px" },
      );
observeLayoutTypography((transaction) => {
  byteMeasurement?.clearFontMeasurements();
  for (const controller of active) controller.typographyChanged(transaction);
}, numericLifetime.signal);

function blocks(root: ParentNode): HTMLElement[] {
  return [
    ...(root instanceof HTMLElement && root.matches(".gauge:not([data-diagram]),.bl-bit-layout,.bl-group")
      ? [root]
      : []),
    ...root.querySelectorAll<HTMLElement>(".gauge:not([data-diagram]),.bl-bit-layout,.bl-group"),
  ];
}
export async function initNumericLayouts(
  root: ParentNode = document,
  options: { once?: boolean; signal?: AbortSignal } = {},
): Promise<void> {
  options.signal?.throwIfAborted();
  const items = blocks(root);
  if (!items.length) return;
  await waitForLayoutFonts(root, undefined, options.signal);
  if (options.once) {
    for (const block of items) {
      options.signal?.throwIfAborted();
      if (block.matches(".gauge")) layoutGauge(block);
      else if (block.matches(".bl-group")) layoutBytes(block);
      else layoutBits(block);
      block.dataset.numericLayoutReady = "true";
    }
    return;
  }
  const runBatch = async (batch: HTMLElement[]) => {
    for (const block of batch) {
      options.signal?.throwIfAborted();
      if (!block.isConnected) continue;
      const existing = controllers.get(block);
      if (existing) {
        existing.layout();
        continue;
      }
      const controller = new NumericController(block);
      controllers.set(block, controller);
      active.add(controller);
    }
  };
  const { initial, deferred } = partitionVisualLayouts(items, (block) => block);
  await runBatch(initial);
  deferredObservers.get(root)?.disconnect();
  const observer = observeDeferredVisualLayouts(deferred, (block) => block, runBatch, options.signal);
  if (observer) deferredObservers.set(root, observer);
}
export function disposeNumericLayouts(root: ParentNode): void {
  deferredObservers.get(root)?.disconnect();
  deferredObservers.delete(root);
  for (const block of blocks(root)) {
    const controller = controllers.get(block);
    if (!controller) continue;
    controller.destroy();
    active.delete(controller);
    controllers.delete(block);
  }
}

window.addEventListener(
  "pagehide",
  (event) => {
    if (event.persisted) return;
    numericLifetime.abort();
    numericVisibility?.disconnect();
    for (const controller of active) controller.destroy();
    active.clear();
  },
  { signal: numericLifetime.signal },
);
