import { routeFigureEdge } from "../../../shared/figures/figure-geometry.mjs";
import { settleLayout } from "../../reader/presence";
import { readerCopy } from "../../../shared/reader/reader-copy.mjs";
import { dslDetailOutput } from "../../../shared/dsl/dsl-detail-output.mjs";
import {
  figureTime as fmt,
  figureDuration as duration,
  figureTicks,
} from "../../../shared/figures/figure-time.mjs";
import {
  figureCounterBounds,
  figureCounterWindow,
  nearestFigureSample,
} from "../../../shared/figures/figure-counter.mjs";
import { FigureLanes } from "../../../shared/figures/figure-lanes.mjs";
import { cancelGanttContent, hasGanttContentLease, withGanttContent } from "./gantt-content";
interface Task {
  id: string;
  label: string;
  annotations?: { sources: unknown[]; note?: unknown };
  start: number;
  end: number;
  after: string[];
  budget?: number;
  state: string;
  track: string;
}
interface Counter {
  id: string;
  label: string;
  unit: string;
  samples: { time: number; value: number }[];
}
interface GanttSpec {
  min: number;
  max: number;
  unit: string;
  tasks: Task[];
  counters: Counter[];
}
interface View {
  spec: GanttSpec;
  from: number;
  to: number;
  dependencies: boolean;
  collapsed: Set<string>;
  selected?: string;
  cursor?: number;
  announcement: string;
  draftFrom: string;
  draftTo: string;
  brush?: { from: number; to: number };
  paintedRange: { from: number; to: number };
  foldRevision: number;
  paintedFoldRevision: number;
}
const views = new WeakMap<HTMLElement, View>(),
  counterBounds = new WeakMap<Counter, ReturnType<typeof figureCounterBounds>>(),
  ns = "http://www.w3.org/2000/svg";
const eventProjection = new WeakMap<HTMLElement, View["paintedRange"]>(),
  counterProjection = new WeakMap<SVGPolylineElement, { range: View["paintedRange"]; cursor?: number }>(),
  selectedDetailProjection = new WeakMap<HTMLElement, string | undefined>();
let publishing: HTMLElement | undefined;
const ganttFigures = (root: ParentNode): HTMLElement[] => [
  ...(root instanceof HTMLElement && root.matches("[data-gantt]") ? [root] : []),
  ...root.querySelectorAll<HTMLElement>("[data-gantt]"),
];
function viewFor(figure: HTMLElement): View {
  let view = views.get(figure);
  if (view) return view;
  const spec = JSON.parse(figure.querySelector(".gt-spec")!.textContent!) as GanttSpec;
  view = {
    spec,
    from: spec.min,
    to: spec.max,
    dependencies: false,
    collapsed: new Set(),
    announcement: readerCopy.ganttSelectionHelp,
    draftFrom:
      figure.querySelector<HTMLInputElement>("[data-gantt-from]")?.value ?? inputValue(spec.min, spec.unit),
    draftTo:
      figure.querySelector<HTMLInputElement>("[data-gantt-to]")?.value ?? inputValue(spec.max, spec.unit),
    paintedRange: { from: spec.min, to: spec.max },
    foldRevision: 0,
    paintedFoldRevision: 0,
  };
  views.set(figure, view);
  return view;
}
function inputs(figure: HTMLElement) {
  return [
    figure.querySelector<HTMLInputElement>("[data-gantt-from]")!,
    figure.querySelector<HTMLInputElement>("[data-gantt-to]")!,
  ] as const;
}
const inputValue = (value: number, unit: string): string =>
  unit === "date" ? fmt(value, unit).slice(0, 10) : String(value);
function write(input: HTMLInputElement, value: number, unit: string): void {
  input.value = inputValue(value, unit);
}
function restoreDraft(figure: HTMLElement, view: View): void {
  const from = figure.querySelector<HTMLInputElement>("[data-gantt-from]"),
    to = figure.querySelector<HTMLInputElement>("[data-gantt-to]"),
    brush = figure.querySelector<HTMLElement>("[data-gantt-brush]");
  if (from && from.value !== view.draftFrom) from.value = view.draftFrom;
  if (to && to.value !== view.draftTo) to.value = view.draftTo;
  if (brush) {
    brush.hidden = !view.brush;
    if (view.brush) {
      brush.style.left = ((view.brush.from - view.spec.min) / (view.spec.max - view.spec.min)) * 100 + "%";
      brush.style.width = ((view.brush.to - view.brush.from) / (view.spec.max - view.spec.min)) * 100 + "%";
    }
  }
}
function read(input: HTMLInputElement, unit: string): number {
  return unit === "date" ? Date.parse(input.value + "T00:00:00Z") / 86400000 : Number(input.value);
}
function announce(figure: HTMLElement, text: string): void {
  const view = views.get(figure);
  if (view) view.announcement = text;
  const status = figure.querySelector<HTMLElement>("[data-gantt-selection]");
  if (status) status.textContent = text;
}
function act(figure: HTMLElement, operation: () => void): void {
  void withGanttContent(figure, () => {
    const view = views.get(figure);
    if (view) restoreDraft(figure, view);
    operation();
    delete figure.dataset.visualLayoutFailed;
    figure.classList.remove("has-runtime-error");
  }).catch((error) => {
    if (!figure.isConnected || (error instanceof DOMException && error.name === "AbortError")) return;
    figure.dataset.visualLayoutFailed = "true";
    figure.classList.add("has-runtime-error");
    console.error("[gantt layout]", error);
  });
}
function trackVisibility(figure: HTMLElement, view: View): void {
  const tracks = new Map(
    [...figure.querySelectorAll<HTMLElement>("[data-gantt-track]")].map((e) => [e.dataset.ganttTrack!, e]),
  );
  tracks.forEach((track) => {
    let parent = track.dataset.ganttParent,
      hidden = false;
    while (parent) {
      if (view.collapsed.has(parent)) hidden = true;
      parent = tracks.get(parent)?.dataset.ganttParent;
    }
    track.hidden = hidden;
  });
  figure.querySelectorAll<HTMLButtonElement>("[data-gantt-collapse]").forEach((button) => {
    const open = !view.collapsed.has(button.dataset.ganttCollapse!);
    button.setAttribute("aria-expanded", String(open));
    const marker = button.querySelector<HTMLElement>("[data-gantt-fold-marker]");
    if (marker) marker.textContent = open ? "▾ " : "▸ ";
  });
}
function dependencies(figure: HTMLElement, view: View): void {
  const svg = figure.querySelector<SVGSVGElement>(".gt-dependencies"),
    stage = figure.querySelector<HTMLElement>(".gt-stage");
  // A passive source-window update may not currently mount the plot.
  if (!svg || !stage) return;
  svg.replaceChildren();
  if (!view.dependencies) return;
  svg.setAttribute("viewBox", `0 0 ${stage.offsetWidth} ${stage.offsetHeight}`);
  const events = new Map(
      [...figure.querySelectorAll<HTMLElement>("[data-gantt-event]")].map((e) => [e.dataset.ganttEvent!, e]),
    ),
    origin = stage.getBoundingClientRect(),
    scale = origin.width / stage.offsetWidth || 1;
  const boxes = new Map(
    [...events]
      .filter(([, e]) => !e.hidden && e.offsetParent)
      .map(([id, e]) => {
        const r = e.getBoundingClientRect();
        return [
          id,
          {
            x: (r.left - origin.left) / scale,
            y: (r.top - origin.top) / scale,
            width: r.width / scale,
            height: r.height / scale,
          },
        ];
      }),
  );
  const obstacles = [...boxes.values(), ...figure.querySelectorAll<HTMLElement>(".gt-track-name")].map(
      (b) => {
        if (b instanceof HTMLElement) {
          const r = b.getBoundingClientRect(),
            row = b.parentElement!.getBoundingClientRect();
          return {
            // Track names stick over the scrolling plot. Route in the native
            // row's flow coordinates; the sticky overlay must not turn into
            // an obstacle covering otherwise valid task endpoints after pan.
            x: (row.left - origin.left) / scale,
            y: (r.top - origin.top) / scale,
            width: r.width / scale,
            height: r.height / scale,
          };
        }
        return b;
      },
    ),
    paths: { x: number; y: number }[][] = [];
  for (const task of view.spec.tasks)
    for (const id of task.after) {
      if (view.selected && view.selected !== task.id && view.selected !== id) continue;
      const a = boxes.get(id),
        b = boxes.get(task.id);
      if (!a || !b) continue;
      const start = { x: a.x + a.width, y: a.y + a.height / 2, width: 0, height: 0 },
        end = { x: b.x, y: b.y + b.height / 2, width: 0, height: 0 };
      // Touching intervals already share a visible boundary. Drawing a head in
      // that zero-length gap would cover the neighboring task.
      if (Math.abs(start.x - end.x) < 2 && Math.abs(start.y - end.y) < 1) continue;
      const points = routeFigureEdge(
        start,
        end,
        obstacles.filter((r) => r !== a && r !== b),
        stage.offsetWidth,
        stage.offsetHeight,
        [],
        {
          paths,
          clearance: 0,
        },
      );
      paths.push(points);
      const edge = document.createElementNS(ns, "path"),
        last = points.at(-1)!,
        previous = points.at(-2)!,
        dx = last.x - previous.x,
        dy = last.y - previous.y,
        len = Math.hypot(dx, dy) || 1,
        ux = dx / len,
        uy = dy / len,
        head = Math.min(9, len),
        wing = Math.min(4.5, len / 2);
      edge.setAttribute(
        "d",
        points.map((p, i) => (i ? "L" : "M") + p.x + " " + p.y).join(" ") +
          ` M${last.x - ux * head - uy * wing} ${last.y - uy * head + ux * wing}L${last.x} ${last.y}L${last.x - ux * head + uy * wing} ${last.y - uy * head - ux * wing}`,
      );
      edge.dataset.ganttEdge = id + "->" + task.id;
      edge.setAttribute("fill", "none");
      edge.setAttribute("stroke", "var(--text-secondary)");
      edge.setAttribute("stroke-width", "1.5");
      edge.setAttribute("stroke-linejoin", "round");
      svg.append(edge);
    }
}
/** Pack visible glyph footprints, keeping authored duration and milestone positions exact. */
function packTracks(figure: HTMLElement): void {
  for (const plot of figure.querySelectorAll<HTMLElement>(".gt-track-plot")) {
    const events = [...plot.querySelectorAll<HTMLElement>("[data-gantt-event]")].filter((el) => !el.hidden);
    if (!events.length) continue;
    const levels = new FigureLanes(),
      width = plot.clientWidth;
    const sorted = events
      .map((el) => ({
        el,
        left: (parseFloat(el.style.left) / 100) * width,
        right: ((parseFloat(el.style.left) + parseFloat(el.style.width)) / 100) * width,
      }))
      .sort((a, b) => a.left - b.left || b.right - a.right);
    for (const { el, left, right } of sorted) {
      const milestone = el.classList.contains("gt-milestone"),
        start = left - (milestone ? 12 : 0),
        end = right + (milestone ? 12 : 0);
      const lane = levels.place(start, end);
      el.style.top = `calc(var(--gt-lane-step)*${lane} + .588235em)`;
    }
    plot.style.height = `calc(var(--gt-lane-step)*${Math.max(1, levels.count)} + .941176em)`;
  }
}
function update(
  figure: HTMLElement,
  view: View,
  options: { layout?: boolean; publish?: boolean } = {},
): void {
  restoreDraft(figure, view);
  const { from, to, spec } = view,
    span = to - from,
    rangeChanged = view.paintedRange.from !== from || view.paintedRange.to !== to,
    range = rangeChanged ? { from, to } : view.paintedRange,
    related = new Set<string>();
  let projected = false;
  if (view.selected) {
    const task = spec.tasks.find((t) => t.id === view.selected)!;
    related.add(task.id);
    task.after.forEach((id) => related.add(id));
    spec.tasks.filter((t) => t.after.includes(task.id)).forEach((t) => related.add(t.id));
  }
  figure.querySelectorAll<HTMLElement>("[data-gantt-event],[data-gantt-summary]").forEach((el) => {
    const start = Number(el.dataset.start),
      end = Number(el.dataset.end);
    if (eventProjection.get(el) !== range) {
      projected = true;
      el.hidden = end < from || start > to;
      el.style.left = Math.max(0, ((start - from) / span) * 100) + "%";
      el.style.width = Math.max(0, ((Math.min(to, end) - Math.max(from, start)) / span) * 100) + "%";
      eventProjection.set(el, range);
    }
    if (el.dataset.ganttEvent) {
      el.classList.toggle("is-selected", el.dataset.ganttEvent === view.selected);
      el.classList.toggle("is-related", related.has(el.dataset.ganttEvent));
      el.classList.toggle("is-dim", !!view.selected && !related.has(el.dataset.ganttEvent));
    }
  });
  if (rangeChanged || options.layout) {
    const ticks = figure.querySelector<HTMLElement>(".gt-ticks");
    ticks?.replaceChildren();
    if (ticks)
      for (const value of figureTicks(from, to, spec.unit)) {
        const tick = document.createElement("span");
        tick.style.left = ((value - from) / span) * 100 + "%";
        tick.textContent = fmt(value, spec.unit);
        ticks.append(tick);
      }
    const output = figure.querySelector<HTMLOutputElement>("[data-gantt-range]");
    if (output) output.value = fmt(from, spec.unit) + " — " + fmt(to, spec.unit);
    const window = figure.querySelector<HTMLElement>("[data-gantt-window]");
    if (window) {
      window.style.left = ((from - spec.min) / (spec.max - spec.min)) * 100 + "%";
      window.style.width = (span / (spec.max - spec.min)) * 100 + "%";
    }
  }
  const locate = figure.querySelector<HTMLButtonElement>("[data-gantt-action=locate]");
  if (locate) locate.disabled = !view.selected;
  const announcement = figure.querySelector<HTMLElement>("[data-gantt-selection]");
  if (announcement && announcement.textContent !== view.announcement)
    announcement.textContent = view.announcement;
  for (const counter of spec.counters) {
    const poly = figure.querySelector<SVGPolylineElement>(
      `[data-gantt-counter="${CSS.escape(counter.id)}"]`,
    )!;
    if (!poly) continue;
    const previous = counterProjection.get(poly),
      curveChanged = previous ? previous.range !== range : from !== spec.min || to !== spec.max,
      cursorChanged = !previous || previous.cursor !== view.cursor;
    if (!curveChanged && !cursorChanged) continue;
    if (curveChanged) {
      let bounds = counterBounds.get(counter);
      if (!bounds) {
        bounds = figureCounterBounds(counter.samples);
        counterBounds.set(counter, bounds);
      }
      const lo = bounds.low,
        hi = Math.max(lo + 1, bounds.high),
        window = figureCounterWindow(counter.samples, from, to);
      let points = "";
      for (let index = window.from; index < window.to; index++) {
        const sample = counter.samples[index];
        if (points) points += " ";
        points += `${((sample.time - from) / span) * 1000},${65 - ((sample.value - lo) / (hi - lo)) * 55}`;
      }
      poly.setAttribute("points", points);
    }
    const svg = poly.ownerSVGElement!;
    svg.querySelector("[data-gantt-cursor]")?.remove();
    if (view.cursor !== undefined && view.cursor >= from && view.cursor <= to) {
      const line = document.createElementNS(ns, "line"),
        x = ((view.cursor - from) / span) * 1000;
      for (const [k, v] of Object.entries({
        x1: x,
        x2: x,
        y1: 0,
        y2: 72,
        stroke: "var(--accent)",
        "stroke-dasharray": "3 3",
        "data-gantt-cursor": "",
      }))
        line.setAttribute(k, String(v));
      svg.append(line);
    }
    counterProjection.set(poly, { range, cursor: view.cursor });
  }
  const selectedDetail = figure.querySelector<HTMLElement>("[data-gantt-selected-detail]");
  if (selectedDetail && selectedDetailProjection.get(selectedDetail) !== view.selected) {
    const task = spec.tasks.find((t) => t.id === view.selected),
      detail = dslDetailOutput(task?.annotations || { sources: [] }, {
        id: figure.id + "-selected-detail",
      });
    selectedDetail.innerHTML = detail.body;
    selectedDetail.removeAttribute("data-dsl-detail-owner");
    selectedDetail.removeAttribute("aria-describedby");
    for (const [name, value] of Object.entries(detail.attributes))
      selectedDetail.setAttribute(name, value === true ? "" : String(value));
    selectedDetailProjection.set(selectedDetail, view.selected);
  }
  if (view.foldRevision !== view.paintedFoldRevision || projected || options.layout)
    trackVisibility(figure, view);
  if (rangeChanged || projected || options.layout) packTracks(figure);
  dependencies(figure, view);
  view.paintedRange = range;
  view.paintedFoldRevision = view.foldRevision;
  if (options.publish === false) return;
  const prior = publishing;
  publishing = figure;
  try {
    globalThis.dispatchEvent(new CustomEvent("airi:presentation-commit", { detail: { root: figure } }));
  } finally {
    publishing = prior;
  }
}
export function layoutGanttFigures(root: ParentNode): void {
  for (const figure of ganttFigures(root)) {
    packTracks(figure);
    figure.dataset.ganttReady = "true";
    settleLayout(figure);
  }
}
/** One delegated controller; no per-shard observers or retained detached figures. */
export function initGanttFigures(root: HTMLElement): void {
  layoutGanttFigures(root);
  root.addEventListener("focusin", (event) => {
    const target = (event.target as Element).closest<HTMLElement>("[data-gantt-task]");
    const figure = target?.closest<HTMLElement>("[data-gantt]");
    if (target && figure && event.target === target) {
      if (views.get(figure)?.selected !== target.dataset.ganttTask) target.click();
    }
  });
  root.addEventListener("click", (event) => {
    const target = event.target as Element,
      figure = target.closest<HTMLElement>("[data-gantt]");
    if (
      !figure ||
      !target.closest("[data-gantt-task],[data-gantt-counter-hit],[data-gantt-collapse],[data-gantt-action]")
    )
      return;
    act(figure, () => {
      const view = viewFor(figure),
        taskId = target.closest<HTMLElement>("[data-gantt-task]")?.dataset.ganttTask;
      if (taskId) {
        if (view.selected === taskId) return;
        const task = view.spec.tasks.find((t) => t.id === taskId)!;
        view.selected = taskId;
        announce(
          figure,
          `${task.label} · ${({ running: "执行", waiting: "等待", blocked: "阻塞", io: "I/O", milestone: "里程碑" } as Record<string, string>)[task.state]} · 开始 ${fmt(task.start, view.spec.unit)} · 结束 ${fmt(task.end, view.spec.unit)} · 持续 ${duration(task.end - task.start, view.spec.unit)}${task.budget !== undefined ? " · 预算 " + duration(task.budget, view.spec.unit) + " · " + (((task.end - task.start) / task.budget) * 100).toFixed(1) + "%" : ""}`,
        );
        update(figure, view);
        return;
      }
      const counterHit = target.closest<SVGSVGElement>("[data-gantt-counter-hit]");
      if (counterHit) {
        const counter = view.spec.counters.find((c) => c.id === counterHit.dataset.ganttCounterHit)!;
        const rect = counterHit.getBoundingClientRect(),
          at = view.from + ((event.clientX - rect.left) / rect.width) * (view.to - view.from),
          sample = nearestFigureSample(counter.samples, at);
        view.cursor = sample.time;
        view.selected = undefined;
        announce(
          figure,
          counter.label +
            " · 实际采样 " +
            fmt(sample.time, view.spec.unit) +
            " · " +
            sample.value +
            " " +
            counter.unit,
        );
        update(figure, view);
        return;
      }
      const collapse = target.closest<HTMLButtonElement>("[data-gantt-collapse]");
      if (collapse) {
        const id = collapse.dataset.ganttCollapse!;
        view.collapsed.has(id) ? view.collapsed.delete(id) : view.collapsed.add(id);
        view.foldRevision++;
        update(figure, view);
        return;
      }
      const action = target.closest<HTMLButtonElement>("[data-gantt-action]");
      if (!action) return;
      if (action.dataset.ganttAction === "dependencies") {
        view.dependencies = !view.dependencies;
        action.setAttribute("aria-pressed", String(view.dependencies));
        update(figure, view);
        return;
      }
      const [fromInput, toInput] = inputs(figure);
      let from = read(fromInput, view.spec.unit),
        to = read(toInput, view.spec.unit);
      if (action.dataset.ganttAction === "all") {
        from = view.spec.min;
        to = view.spec.max;
      } else if (action.dataset.ganttAction === "locate") {
        const task = view.spec.tasks.find((t) => t.id === view.selected);
        if (!task) return;
        const pad = Math.max(
          view.spec.unit === "date" ? 1 : task.end > task.start ? 0 : (view.spec.max - view.spec.min) * 0.025,
          (task.end - task.start) * 0.15,
        );
        from = Math.max(view.spec.min, task.start - pad);
        to = Math.min(view.spec.max, task.end + pad);
        const tracks = new Map(
          [...figure.querySelectorAll<HTMLElement>("[data-gantt-track]")].map((e) => [
            e.dataset.ganttTrack!,
            e,
          ]),
        );
        let track = tracks.get(task.track);
        while (track) {
          if (view.collapsed.delete(track.dataset.ganttTrack!)) view.foldRevision++;
          track = tracks.get(track.dataset.ganttParent || "");
        }
      } else if (!fromInput.value || !toInput.value) {
        announce(figure, "请填写有效的起止值。");
        return;
      }
      if (view.spec.unit === "date") {
        from = Math.floor(from);
        to = Math.ceil(to);
      }
      if (
        !Number.isFinite(from) ||
        !Number.isFinite(to) ||
        from >= to ||
        from < view.spec.min ||
        to > view.spec.max
      ) {
        announce(figure, "起止值须在完整时间范围内，终点须晚于起点。");
        return;
      }
      view.from = from;
      view.to = to;
      write(fromInput, from, view.spec.unit);
      write(toInput, to, view.spec.unit);
      view.draftFrom = fromInput.value;
      view.draftTo = toInput.value;
      view.brush = undefined;
      announce(
        figure,
        "窗口跨度 " +
          duration(to - from, view.spec.unit) +
          " · 覆盖 " +
          view.spec.tasks.filter((t) => t.start <= to && t.end >= from).length +
          " 个任务区间",
      );
      update(figure, view);
      if (action.dataset.ganttAction === "locate" && view.selected)
        figure
          .querySelector<HTMLElement>(`[data-gantt-event="${CSS.escape(view.selected)}"]`)
          ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  });
  root.addEventListener("input", (event) => {
    const input = event.target instanceof HTMLInputElement ? event.target : null,
      figure = input?.closest<HTMLElement>("[data-gantt]");
    if (!input || !figure || !input.matches("[data-gantt-from],[data-gantt-to]")) return;
    const view = viewFor(figure);
    if (input.hasAttribute("data-gantt-from")) view.draftFrom = input.value;
    else view.draftTo = input.value;
  });
  root.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const figure = (event.target as Element).closest<HTMLElement>("[data-gantt]");
    if (figure) {
      const view = views.get(figure);
      if (view)
        act(figure, () => {
          view.selected = undefined;
          view.cursor = undefined;
          update(figure, view);
        });
    }
  });
  let drag: {
    figure: HTMLElement;
    view: View;
    range: [number, number];
    start: number;
    left: number;
    width: number;
    pointer: number;
  } | null = null;
  root.addEventListener(
    "pointerdown",
    (event) => {
      if (event.button !== 0) return;
      const target = event.target as Element,
        overview = target.closest<HTMLElement>(".gt-overview"),
        plot = overview || target.closest<HTMLElement>(".gt-track-plot"),
        figure = plot?.closest<HTMLElement>("[data-gantt]");
      if (!plot || !figure || (!overview && !event.shiftKey)) return;
      const rect = plot.getBoundingClientRect(),
        view = viewFor(figure);
      drag = {
        figure,
        view,
        range: overview ? [view.spec.min, view.spec.max] : [view.from, view.to],
        start: event.clientX,
        left: rect.left,
        width: rect.width,
        pointer: event.pointerId,
      };
      root.setPointerCapture(event.pointerId);
      event.preventDefault();
      event.stopPropagation();
    },
    true,
  );
  root.addEventListener("pointermove", (event) => {
    if (!drag || event.pointerId !== drag.pointer) return;
    const { view, figure, left, width, start, range } = drag,
      at = (x: number) => range[0] + Math.max(0, Math.min(1, (x - left) / width)) * (range[1] - range[0]);
    let a = at(Math.min(start, event.clientX)),
      b = at(Math.max(start, event.clientX));
    if (view.spec.unit === "date") {
      a = Math.floor(a);
      b = Math.ceil(b);
    }
    view.draftFrom = inputValue(a, view.spec.unit);
    view.draftTo = inputValue(b, view.spec.unit);
    view.brush = { from: a, to: b };
    restoreDraft(figure, view);
    announce(
      figure,
      "已选 " +
        fmt(a, view.spec.unit) +
        " — " +
        fmt(b, view.spec.unit) +
        " · 跨度 " +
        duration(b - a, view.spec.unit),
    );
  });
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"])
    root.addEventListener(type, () => {
      drag = null;
    });
  root.addEventListener("airi:content-evicting", (event) => {
    const scope = (event as CustomEvent<{ root?: HTMLElement }>).detail?.root ?? event.target;
    if (!(scope instanceof HTMLElement)) return;
    cancelGanttContent(scope);
    if (drag && scope.contains(drag.figure)) drag = null;
  });
  addEventListener("pagehide", () => {
    cancelGanttContent(root);
    drag = null;
  });
  globalThis.addEventListener("resize", () => {
    for (const figure of root.querySelectorAll<HTMLElement>("[data-gantt]")) {
      const view = views.get(figure);
      if (view) {
        packTracks(figure);
        dependencies(figure, view);
      }
    }
  });
  const refresh = (changed?: Node) => {
    if (publishing && changed === publishing) return;
    let scope: ParentNode = root;
    if (changed instanceof Node) {
      if (root.contains(changed)) {
        const element = changed instanceof Element ? changed : changed.parentElement;
        scope = element?.closest<HTMLElement>("[data-gantt]") ?? element ?? root;
      } else if (!changed.contains(root)) return;
    }
    for (const figure of ganttFigures(scope)) {
      const view = views.get(figure);
      if (view && !hasGanttContentLease(figure)) update(figure, view, { layout: true, publish: false });
    }
  };
  globalThis.addEventListener("airi:presentation-commit", (event) =>
    refresh((event as CustomEvent<{ root?: Node }>).detail?.root),
  );
  for (const type of ["airi:content-materialized", "airi:content-evicted"])
    root.addEventListener(type, (event) => refresh((event as CustomEvent<{ root?: Node }>).detail?.root));
}
