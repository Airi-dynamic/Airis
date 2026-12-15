import { diagramTimingRecord } from "../../../shared/figures/diagram-timing-record.mjs";
import { figureTime, figureDuration } from "../../../shared/figures/figure-time.mjs";
import { projectGanttPresentation } from "./gantt-native-projection";
import {
  ganttTrackClosed,
  toggleGanttTrack,
  openGanttTrack,
  type GanttPresentation,
} from "./gantt-native-state";
import type { DiagramRecordSource, DiagramNativeRecord } from "../../diagram/scene/diagram-record-source";
import type { DiagramTiming } from "../../diagram/layout/diagram-layout-input";

type Options = {
  signal: AbortSignal;
  source(): DiagramRecordSource | null | undefined;
  prepare(signal: AbortSignal): Promise<void>;
  state(): GanttPresentation;
  change(state: GanttPresentation, signal: AbortSignal, geometry: boolean): Promise<void>;
  hold(key: string, signal: AbortSignal): void;
  reveal(key: string, signal: AbortSignal): Promise<HTMLElement | null>;
};
const timing = (record: DiagramNativeRecord) =>
  diagramTimingRecord((name: string) => record.attributes.get(name)) as DiagramTiming;
const domTiming = (element: Element | null) =>
  diagramTimingRecord((name: string) => element?.getAttribute(name)) as DiagramTiming | undefined;

type TimedTarget = { id: string; meta: DiagramTiming; key?: string };
const recordTarget = (record: DiagramNativeRecord): TimedTarget => ({
  id: record.attributes.get("data-dg-node")!,
  meta: timing(record),
  key: record.node.key,
});

/** Native controls retain one selected address and one serialized action.
 * Track decisions are immutable radix roots; counter picking reads logarithmic
 * ordinal windows of original samples, with the original earlier-sample tie. */
export function bindGanttNativeControls(figure: HTMLElement, options: Options) {
  const min = Number(figure.dataset.gnMin),
    max = Number(figure.dataset.gnMax),
    unit = figure.dataset.gnUnit!,
    fmt = (value: number) => figureTime(value, unit),
    inputValue = (value: number) => (unit === "date" ? fmt(value).slice(0, 10) : String(value)),
    dialog = document.createElement("dialog"),
    form = document.createElement("form"),
    from = document.createElement("input"),
    to = document.createElement("input"),
    apply = document.createElement("button"),
    cancel = document.createElement("button"),
    status = document.createElement("p"),
    announcement = document.createElement("span");
  dialog.setAttribute("aria-label", "甘特图时间选区");
  dialog.dataset.searchIgnore = "true";
  dialog.className = "dg-member-browser";
  for (const [input, label] of [
    [from, "选区起点"],
    [to, "选区终点"],
  ] as const) {
    input.type = unit === "date" ? "date" : "number";
    input.step = unit === "date" ? "1" : "any";
    input.required = true;
    input.setAttribute("aria-label", label + "，" + (unit === "date" ? "UTC 日期" : unit));
    const wrapper = document.createElement("label");
    wrapper.append(label + " ", input);
    form.append(wrapper);
  }
  apply.classList.add("tb-btn");
  cancel.classList.add("tb-btn");
  apply.type = "submit";
  apply.textContent = "放大选区";
  cancel.type = "button";
  cancel.textContent = "关闭时间选区";
  status.setAttribute("role", "status");
  announcement.setAttribute("role", "status");
  announcement.dataset.searchIgnore = "true";
  announcement.className = "gn-selection";
  form.append(apply, cancel, status);
  dialog.append(form);
  figure.append(dialog, announcement);
  let tasks: Promise<void> = Promise.resolve(),
    refreshRequest: AbortController | undefined;
  const act = (operation: (signal: AbortSignal) => Promise<void>) => {
    const job = tasks.then(async () => {
      options.signal.throwIfAborted();
      apply.disabled = true;
      try {
        await options.prepare(options.signal);
        await operation(options.signal);
      } finally {
        apply.disabled = false;
      }
    });
    tasks = job.catch((error) => {
      if (options.signal.aborted) return;
      const text = error instanceof Error ? error.message : String(error);
      status.textContent = announcement.textContent = text;
    });
  };
  const member = (kind: "node" | "group", id: string) =>
    figure.querySelector<HTMLElement>(`[data-dg-${kind}="${CSS.escape(id)}"]`);
  const findTarget = async (id: string, signal: AbortSignal): Promise<TimedTarget | null> => {
    const source = options.source();
    if (source) {
      const record = await source.get("node", id, signal);
      return record ? recordTarget(record) : null;
    }
    const meta = domTiming(member("node", id));
    return meta ? { id, meta } : null;
  };
  const focusTarget = async ({ id, key }: TimedTarget, signal: AbortSignal) => {
    const element = key ? await options.reveal(key, signal) : member("node", id);
    if (!key) element?.scrollIntoView({ block: "nearest", inline: "nearest" });
    element?.focus({ preventScroll: true });
  };
  const refresh = () => {
    const state = options.state();
    projectGanttPresentation(figure, state);
    const range = figure.querySelector("[data-gn-range]");
    if (range) range.textContent = fmt(state.from ?? min) + " — " + fmt(state.to ?? max);
    const window = figure.querySelector<HTMLElement>("[data-gn-window]");
    if (window) {
      window.style.left = (((state.from ?? min) - min) / (max - min)) * 100 + "%";
      window.style.width = (((state.to ?? max) - (state.from ?? min)) / (max - min)) * 100 + "%";
    }
    figure
      .querySelector('[data-gn-action="dependencies"]')
      ?.setAttribute("aria-pressed", String(state.dependencies));
    const locate = figure.querySelector<HTMLButtonElement>('[data-gn-action="locate"]');
    if (locate) locate.disabled = !state.selected;
    const fraction =
      state.cursor === undefined
        ? undefined
        : (state.cursor - (state.from ?? min)) / ((state.to ?? max) - (state.from ?? min));
    figure.classList.toggle("gn-has-cursor", fraction !== undefined && fraction >= 0 && fraction <= 1);
    if (fraction !== undefined) figure.style.setProperty("--gn-cursor", fraction * 100 + "%");
    for (const member of figure.querySelectorAll<HTMLElement>("[data-dg-node]"))
      member.classList.toggle("gn-selected", member.dataset.dgNode === state.selected);
    for (const register of figure.querySelectorAll<HTMLElement>("[data-gn-select-task]")) {
      const selected = register.dataset.gnSelectTask === state.selected;
      register.classList.toggle("gn-selected", selected);
      register.setAttribute("aria-pressed", String(selected));
      register.closest(".gn-task-key")?.classList.toggle("gn-selected", selected);
    }
    refreshRequest?.abort();
    const own = new AbortController(),
      signal = AbortSignal.any([own.signal, options.signal]);
    refreshRequest = own;
    void (async () => {
      for (const button of figure.querySelectorAll<HTMLButtonElement>("[data-gn-fold]")) {
        const closed = await ganttTrackClosed(state, button.dataset.gnFold!, signal);
        signal.throwIfAborted();
        button.setAttribute("aria-expanded", String(!closed));
      }
    })().catch((error) => {
      if (!signal.aborted) announcement.textContent = String(error);
    });
  };
  const announceSelection = (meta: DiagramTiming) => {
    announcement.textContent =
      meta.kind === "sample"
        ? `实际采样 ${fmt(meta.time!)} · ${meta.value} ${meta.counterUnit}`
        : `开始 ${fmt(meta.start!)} · 结束 ${fmt(meta.end!)} · 持续 ${figureDuration(meta.end! - meta.start!, unit)}${meta.budget === undefined ? "" : " · 预算 " + figureDuration(meta.budget, unit)}`;
  };
  const choose = async (target: TimedTarget, signal: AbortSignal) => {
    const { id, meta, key } = target;
    if (key) options.hold(key, signal);
    await options.change(
      { ...options.state(), selected: id, cursor: meta.kind === "sample" ? meta.time : undefined },
      signal,
      false,
    );
    announceSelection(meta);
    await focusTarget(target, signal);
  };
  figure.addEventListener(
    "focusin",
    (event) => {
      const node =
        event.target instanceof Element ? event.target.closest<HTMLElement>(".gn-task,.gn-sample") : null;
      if (!node || node.dataset.dgNode === options.state().selected) return;
      const id = node.dataset.dgNode!,
        meta = domTiming(node);
      if (!meta) return;
      act(async (signal) => {
        await options.change(
          { ...options.state(), selected: id, cursor: meta.kind === "sample" ? meta.time : undefined },
          signal,
          false,
        );
        announceSelection(meta);
      });
    },
    { signal: options.signal },
  );
  const pickCounter = async (id: string, time: number, signal: AbortSignal) => {
    const source = options.source();
    if (!source) {
      const samples = figure.querySelectorAll<HTMLElement>(
        `.gn-sample[data-dg-timing-parent="${CSS.escape(id)}"]`,
      );
      let nearest: TimedTarget | undefined;
      let distance = Infinity;
      for (const sample of samples) {
        const meta = domTiming(sample);
        const key = sample.dataset.dgNode;
        if (!key || meta?.time === undefined) continue;
        const delta = Math.abs(meta.time - time);
        if (delta < distance) {
          distance = delta;
          nearest = { id: key, meta };
        }
      }
      if (nearest) await choose(nearest, signal);
      return;
    }
    const counter = await source.get("group", id, signal);
    if (!counter) return;
    const meta = timing(counter),
      first = meta.start!,
      count = meta.count!;
    const sample = async (index: number) => {
      for await (const record of source.recordRange("node", first + index, first + index + 1, signal))
        return record;
      throw Error("指标原始采样缺失");
    };
    let lo = 0,
      hi = count;
    while (lo < hi) {
      const mid = lo + Math.floor((hi - lo) / 2),
        record = await sample(mid);
      if (timing(record).time! < time) lo = mid + 1;
      else hi = mid;
    }
    let record = await sample(Math.min(count - 1, lo));
    if (lo > 0 && lo < count) {
      const before = await sample(lo - 1);
      if (time - timing(before).time! <= timing(record).time! - time) record = before;
    }
    await choose(recordTarget(record), signal);
  };
  figure.addEventListener(
    "click",
    (event) => {
      const target = event.target instanceof Element ? event.target : null,
        register = target?.closest<HTMLButtonElement>("[data-gn-select-task]"),
        fold = target?.closest<HTMLButtonElement>("[data-gn-fold]"),
        action = target?.closest<HTMLButtonElement>("[data-gn-action]")?.dataset.gnAction,
        node = target?.closest<HTMLElement>(".gn-task,.gn-sample"),
        counter = target?.closest<HTMLElement>(".gn-counter-plot");
      if (fold)
        act(async (signal) =>
          options.change(await toggleGanttTrack(options.state(), fold.dataset.gnFold!, signal), signal, true),
        );
      else if (node || register)
        act(async (signal) => {
          const record = await findTarget(node?.dataset.dgNode ?? register!.dataset.gnSelectTask!, signal);
          if (record) await choose(record, signal);
        });
      else if (counter) {
        const rect = counter.getBoundingClientRect(),
          state = options.state(),
          time =
            (state.from ?? min) +
            Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) *
              ((state.to ?? max) - (state.from ?? min));
        act((signal) => pickCounter(counter.dataset.dgTimingPoint!, time, signal));
      } else if (action === "range") {
        from.value = inputValue(options.state().from ?? min);
        to.value = inputValue(options.state().to ?? max);
        status.textContent = "";
        dialog.showModal();
      } else if (action === "all")
        act((signal) => options.change({ ...options.state(), from: undefined, to: undefined }, signal, true));
      else if (action === "dependencies")
        act((signal) =>
          options.change({ ...options.state(), dependencies: !options.state().dependencies }, signal, true),
        );
      else if (action === "locate")
        act(async (signal) => {
          const selected = options.state().selected;
          const target = selected && (await findTarget(selected, signal));
          if (!target) return;
          const { meta, key } = target,
            start = meta.start ?? meta.time!,
            end = meta.end ?? meta.time!,
            pad = Math.max(
              unit === "date" ? 1 : 0,
              (end - start) * 0.15,
              start === end ? (max - min) * 0.025 : 0,
            );
          let state = options.state(),
            parent = meta.parent;
          const source = options.source();
          while (parent) {
            state = await openGanttTrack(state, parent, signal);
            if (source) {
              const group = await source.get("group", parent, signal);
              parent = group ? timing(group).parent : undefined;
            } else parent = domTiming(member("group", parent))?.parent;
          }
          if (key) options.hold(key, signal);
          await options.change(
            { ...state, from: Math.max(min, start - pad), to: Math.min(max, end + pad) },
            signal,
            true,
          );
          await focusTarget(target, signal);
        });
    },
    { signal: options.signal },
  );
  form.addEventListener(
    "submit",
    (event) => {
      event.preventDefault();
      const number = (input: HTMLInputElement) =>
          unit === "date" ? Date.parse(input.value + "T00:00:00Z") / 86400000 : Number(input.value),
        a = number(from),
        b = number(to);
      if (
        !from.value ||
        !to.value ||
        !Number.isFinite(a) ||
        !Number.isFinite(b) ||
        a < min ||
        b > max ||
        a >= b
      ) {
        status.textContent = "起止值须在完整时间范围内，终点须晚于起点。";
        return;
      }
      act(async (signal) => {
        await options.change({ ...options.state(), from: a, to: b }, signal, true);
        dialog.close();
      });
    },
    { signal: options.signal },
  );
  cancel.addEventListener("click", () => dialog.close(), { signal: options.signal });
  let drag:
    | {
        pointer: number;
        left: number;
        width: number;
        min: number;
        max: number;
        start: number;
        from: number;
        to: number;
      }
    | undefined;
  const brush = figure.querySelector<HTMLElement>("[data-gn-brush]");
  figure.addEventListener(
    "pointerdown",
    (event) => {
      if (event.button !== 0 || !(event.target instanceof Element)) return;
      const overview = event.target.closest<HTMLElement>("[data-gn-overview]"),
        viewport = event.target.closest(".dg-viewport"),
        plot =
          overview ??
          (event.shiftKey && viewport ? figure.querySelector<HTMLElement>(".gn-time-plot") : null);
      if (!plot) return;
      const rect = plot.getBoundingClientRect(),
        state = options.state(),
        a = overview ? min : (state.from ?? min),
        b = overview ? max : (state.to ?? max),
        at = a + Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) * (b - a);
      drag = {
        pointer: event.pointerId,
        left: rect.left,
        width: rect.width,
        min: a,
        max: b,
        start: at,
        from: at,
        to: at,
      };
      figure.setPointerCapture(event.pointerId);
      event.preventDefault();
      event.stopPropagation();
    },
    { capture: true, signal: options.signal },
  );
  figure.addEventListener(
    "pointermove",
    (event) => {
      if (!drag || drag.pointer !== event.pointerId) return;
      const at =
        drag.min + Math.max(0, Math.min(1, (event.clientX - drag.left) / drag.width)) * (drag.max - drag.min);
      drag.from = unit === "date" ? Math.floor(Math.min(drag.start, at)) : Math.min(drag.start, at);
      drag.to = unit === "date" ? Math.ceil(Math.max(drag.start, at)) : Math.max(drag.start, at);
      if (brush) {
        brush.hidden = false;
        brush.style.left = ((drag.from - min) / (max - min)) * 100 + "%";
        brush.style.width = ((drag.to - drag.from) / (max - min)) * 100 + "%";
      }
      announcement.textContent = `已选 ${fmt(drag.from)} — ${fmt(drag.to)} · 跨度 ${figureDuration(drag.to - drag.from, unit)}`;
    },
    { signal: options.signal },
  );
  figure.addEventListener(
    "pointerup",
    (event) => {
      if (!drag || drag.pointer !== event.pointerId) return;
      const value = drag;
      drag = undefined;
      if (figure.hasPointerCapture(event.pointerId)) figure.releasePointerCapture(event.pointerId);
      if (brush) brush.hidden = true;
      if (value.to > value.from) {
        from.value = inputValue(value.from);
        to.value = inputValue(value.to);
        status.textContent = "";
        dialog.showModal();
      }
    },
    { signal: options.signal },
  );
  for (const type of ["pointercancel", "lostpointercapture"])
    figure.addEventListener(
      type,
      () => {
        drag = undefined;
        if (brush) brush.hidden = true;
      },
      { signal: options.signal },
    );
  options.signal.addEventListener(
    "abort",
    () => {
      refreshRequest?.abort();
      dialog.remove();
      announcement.remove();
    },
    { once: true },
  );
  refresh();
  return { refresh };
}
