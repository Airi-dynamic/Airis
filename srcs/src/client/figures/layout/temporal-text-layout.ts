import type { DslTextMeasurement, LayoutMutation } from "../measurement/dsl-text-measurement";
import { measureSuffixRows } from "./suffix-text-layout";
import { messageArrow } from "../../../shared/dsl/dsl-svg-geometry.mjs";
import { cvTargetViewport } from "../../overlay/cv-viewport";
import { figureScrollRange, scrollFigureTo } from "../figure-scroll";
import {
  preparedTimelineLayout,
  timelineContentWidth,
  type TimelineTextFacts,
} from "./timeline-layout-summary";

/** Native windows and visible timelines measure the same irreducible text.
 * Each event keeps its own operation, outcome and explanation flow. */
export function timelineTextFacts(body: HTMLElement, measure: DslTextMeasurement): TimelineTextFacts {
  const lanes = Number(body.closest<HTMLElement>(".timeline")?.style.getPropertyValue("--tl-lanes")) || 1;
  let atomWidth = 0,
    sourceWidth = 0;
  for (const node of body.querySelectorAll<HTMLElement>(
    ".xt-code,.xt-prose,.xt-cond,.xt-ret,.xt-note,.tl-phase-text,.tl-branch-time,.tl-lane-head",
  )) {
    const event = node.closest<HTMLElement>(".tl-multi-event"),
      span = event
        ? Number(/span\s+(\d+)/u.exec(event.style.gridColumnEnd)?.[1]) || 1
        : node.closest(".tl-multi-global")
          ? lanes
          : 1;
    atomWidth = Math.max(atomWidth, (measure.minimumInlineWidth(node) + 2 - (span - 1) * 12) / span);
  }
  for (const source of body.querySelectorAll<HTMLElement>(".tl-sources")) {
    let width = 0;
    for (const cell of source.querySelectorAll<HTMLElement>(".xt-file,.xt-loc"))
      width += measure.boxTextWidth(cell) + 8;
    sourceWidth = Math.max(sourceWidth, width);
  }
  return {
    labelWidth: Math.max(52, measure.elementColumnWidth(body, ".tl-t", 52, 360)),
    atomWidth: Math.ceil(atomWidth),
    sourceWidth,
  };
}

// Delegation stays on the block: removed shards retain no document listeners,
// and repeated measurements/initializers must not multiply handlers.
const readingFocusBound = new WeakMap<HTMLElement, () => void>();
function bindSwimlaneReadingFocus(block: HTMLElement): () => void {
  const bound = readingFocusBound.get(block);
  if (bound) return bound;
  const selector =
    ".sw-step[data-sw-lane],.sw-note[data-sw-lane],.sw-state[data-sw-lane],.sw-msg,.sw-lane-head";
  const owner = (target: EventTarget | null): HTMLElement | null => {
    const node = target instanceof Element ? target.closest<HTMLElement>(selector) : null;
    return node?.closest(".swimlane") === block ? node : null;
  };
  let pointer: HTMLElement | null = null;
  let focused: HTMLElement | null = null;
  let active: HTMLElement | null = null;
  let followingFocus = false;
  const reveal = () => {
    if (!followingFocus || !owner(document.activeElement)) return;
    // A message spans both participants; its focused label is the readable
    // object, rather than the full arrow or all intervening lanes.
    const target = document.activeElement!.closest<HTMLElement>(
        ".sw-mlabel,.sw-step[data-sw-lane],.sw-note[data-sw-lane],.sw-state[data-sw-lane],.sw-lane-head",
      ),
      scroller = target?.closest<HTMLElement>(".sw-scroll");
    if (!target || !scroller) return;
    const box = target.getBoundingClientRect(),
      bounds = cvTargetViewport(target),
      scrolling = figureScrollRange(scroller),
      delta =
        box.width > bounds.right - bounds.left || box.left < bounds.left
          ? box.left - bounds.left
          : Math.max(0, box.right - bounds.right),
      left = Math.max(0, Math.min(scrolling.maximumLeft, scrolling.left + delta));
    if (Math.abs(left - scrolling.left) > 0.1) scrollFigureTo(scroller, { left, top: scrolling.top });
  };
  readingFocusBound.set(block, reveal);
  const update = () => {
    const next = pointer || focused;
    if (next === active) return;
    active?.classList.remove("is-reading-focus");
    active = next;
    active?.classList.add("is-reading-focus");
    const lanes = new Set(
      next?.classList.contains("sw-msg") ? [next.dataset.swSrc, next.dataset.swDst] : [next?.dataset.swLane],
    );
    for (const node of block.querySelectorAll<HTMLElement>(
      ".sw-heads > .sw-lane-head,.sw-lifelines > .sw-lifeline",
    ))
      node.classList.toggle("is-reading-focus", lanes.has(node.dataset.swLane));
  };
  block.addEventListener("pointerover", (event) => {
    pointer = owner(event.target);
    update();
  });
  block.addEventListener("pointerout", (event) => {
    pointer = owner(event.relatedTarget);
    update();
  });
  block.addEventListener("focusin", (event) => {
    focused = owner(event.target);
    followingFocus = !!focused;
    update();
    reveal();
  });
  block.addEventListener("focusout", (event) => {
    focused = owner(event.relatedTarget);
    followingFocus = !!focused;
    update();
  });
  // Manual browsing takes the camera back from the last focused object.
  for (const type of ["wheel", "touchstart", "keydown"])
    block.addEventListener(type, () => (followingFocus = false), { capture: true, passive: true });
  block.addEventListener("pointerdown", (event) => {
    followingFocus = !!focused && owner(event.target) === focused;
  });
  return reveal;
}

export function createTemporalTextLayout(measure: DslTextMeasurement) {
  const { boxTextWidth } = measure;
  const measureSwimlane = (block: HTMLElement): LayoutMutation => {
    const base = (block.dataset.swBase ?? "").split(",").map(Number);
    if (!base.length || base.some((width) => !Number.isFinite(width) || width < 1)) return () => {};
    const scroller = block.querySelector<HTMLElement>(":scope .sw-scroll");
    const viewport = scroller?.clientWidth || block.clientWidth || 640;
    const fontSize = parseFloat(getComputedStyle(block).fontSize) || 17;
    const laneGap = 10;
    const chipGutter = 12;
    const laneBudget = Math.max(
      (280 * fontSize) / 17,
      (viewport - 32 - (base.length - 1) * laneGap) / base.length,
    );
    const widths = [...base];
    for (const head of block.querySelectorAll<HTMLElement>(".sw-heads > .sw-lane-head")) {
      const lane = Number(head.dataset.swLane),
        card = head.querySelector<HTMLElement>(".sw-lane-card");
      if (card && Number.isInteger(lane) && lane >= 0 && lane < widths.length)
        widths[lane] = Math.max(
          widths[lane],
          Math.ceil(Math.max(Math.min(boxTextWidth(card), laneBudget), measure.minimumInlineWidth(card)) + 2),
        );
    }

    const ownedChips = [
      ...block.querySelectorAll<HTMLElement>(
        ".sw-step[data-sw-lane],.sw-note[data-sw-lane],.sw-state[data-sw-lane]",
      ),
    ];
    const textRows = [
      ...block.querySelectorAll<HTMLElement>(
        ".sw-step[data-sw-lane],.sw-note[data-sw-lane],.sw-state[data-sw-lane],.sw-mlabel",
      ),
    ].flatMap((host) => {
      const primary = host.querySelector<HTMLElement>(":scope > .sw-action");
      if (!primary) return [];
      const message = host.closest<HTMLElement>(".sw-msg");
      return [
        {
          host,
          primary,
          fields: [
            host.querySelector<HTMLElement>(":scope > .sw-outcome"),
            host.querySelector<HTMLElement>(":scope > .sw-explanation"),
          ],
          stacked: true,
          available: message
            ? laneBudget * (Math.abs(Number(message.dataset.swSrc) - Number(message.dataset.swDst)) + 1)
            : laneBudget,
          group: message
            ? `msg:${message.dataset.swSrc}:${message.dataset.swDst}`
            : `lane:${host.dataset.swLane}`,
        },
      ];
    });
    const suffixes = measureSuffixRows(textRows, measure, viewport);
    const chipFrames = textRows.map(({ host }) => measure.horizontalBoxOf(getComputedStyle(host)) + 2);
    const textWidths = new Map(
      textRows.map((row, index) => [row.host, suffixes.widths[index] + chipFrames[index]]),
    );
    for (const chip of ownedChips) {
      const lane = Number(chip.dataset.swLane);
      widths[lane] = Math.max(widths[lane], (textWidths.get(chip) ?? 0) + 2 * chipGutter + 2);
    }
    for (const message of block.querySelectorAll<HTMLElement>(".sw-msg")) {
      const label = message.querySelector<HTMLElement>(".sw-mlabel");
      if (!label) continue;
      const lo = Math.min(Number(message.dataset.swSrc), Number(message.dataset.swDst));
      const hi = Math.max(Number(message.dataset.swSrc), Number(message.dataset.swDst));
      const required = Math.ceil((textWidths.get(label) ?? 0) / 0.94);
      const current =
        widths.slice(lo, hi + 1).reduce((sum, value) => sum + value, 0) +
        (hi - lo) * laneGap -
        Math.abs(widths[lo] - widths[hi]) / 2;
      if (required > current) {
        const share = Math.ceil((required - current) / (hi - lo + 1));
        for (let lane = lo; lane <= hi; lane++) widths[lane] += share;
      }
    }
    const gaps = Math.max(0, widths.length - 1) * laneGap;
    let extra = Math.max(
      0,
      (scroller?.clientWidth ?? 0) - 32 - gaps - widths.reduce((sum, width) => sum + width, 0),
    );
    while (extra > 0) {
      const growable = widths.map((width, index) => ({ width, index })).filter(({ width }) => width < 720);
      if (!growable.length) break;
      const share = Math.max(1, Math.ceil(extra / growable.length));
      for (const { index } of growable) {
        const growth = Math.min(share, 720 - widths[index], extra);
        widths[index] += growth;
        extra -= growth;
      }
    }
    const inner = widths.reduce((sum, width) => sum + width, 0) + gaps;
    const centers = widths.map(
      (width, lane) => widths.slice(0, lane).reduce((sum, width) => sum + width + laneGap, 0) + width / 2,
    );

    // An exclusive event row can use the near half of each adjacent lane.
    // Remeasure only rows that can gain space, after settling the shared tracks.
    const extendedRows = textRows.flatMap((row, index) => {
      const { host, primary, fields } = row;
      const lane = Number(host.dataset.swLane);
      const eventRow = host.parentElement;
      if (!Number.isFinite(widths[lane]) || !eventRow?.matches(".sw-r") || eventRow.childElementCount !== 1)
        return [];
      const half = widths[lane] / 2 - chipGutter;
      let left = half + (lane > 0 ? laneGap + widths[lane - 1] / 2 : 0);
      let right = half + (lane + 1 < widths.length ? laneGap + widths[lane + 1] / 2 : 0);
      const loop = host.closest<HTMLElement>(".sw-loop");
      if (loop) {
        const lo = Number(loop.dataset.swLo),
          hi = Number(loop.dataset.swHi);
        if (!Number.isFinite(widths[lo]) || !Number.isFinite(widths[hi])) return [];
        const inset = (parseFloat(loop.style.getPropertyValue("--sw-loop-inset")) || 0) + chipGutter;
        left = Math.min(left, centers[lane] - centers[lo] + widths[lo] / 2 - inset);
        right = Math.min(right, centers[hi] - centers[lane] + widths[hi] / 2 - inset);
      }
      const frame = chipFrames[index];
      const available = Math.floor(left + right - frame);
      if (available <= 2 * half - frame) return [];
      const fitted = suffixes.sizes[index];
      if (
        boxTextWidth(primary) <= fitted.primary &&
        fields.every((field, layer) => !field || boxTextWidth(field) <= (fitted.fields[layer] ?? 0))
      )
        return [];
      return [{ row: { ...row, available, wrapAtAvailable: true }, left, right, frame }];
    });
    const extendedSuffixes = measureSuffixRows(
      extendedRows.map(({ row }) => row),
      measure,
      viewport,
    );
    const extendedChips = new Map(
      extendedRows.map(({ row, left, right, frame }, index) => [
        row.host,
        { left, right, width: extendedSuffixes.widths[index] + frame },
      ]),
    );
    const chips = ownedChips
      .map((chip) => {
        const lane = Number(chip.dataset.swLane);
        const original = widths[lane] - 2 * chipGutter;
        const extended = extendedChips.get(chip);
        const left = extended?.left ?? original / 2;
        const right = extended?.right ?? original / 2;
        const width = Math.floor(Math.min(left + right, extended?.width ?? textWidths.get(chip) ?? original));
        const shift = Math.max(width / 2 - left, Math.min(0, right - width / 2));
        return {
          chip,
          width,
          shift,
          ownerX: width / 2 - shift - (parseFloat(getComputedStyle(chip).borderLeftWidth) || 0),
        };
      })
      .filter((plan) => Number.isFinite(plan.width));
    const arrows = [...block.querySelectorAll<SVGSVGElement>("svg.sw-line")].map((svg) => {
      const lo = Number(svg.dataset.swLo),
        hi = Number(svg.dataset.swHi);
      const length = centers[hi] - centers[lo];
      return { svg, length };
    });
    return () => {
      const revealFocused = bindSwimlaneReadingFocus(block);
      suffixes.apply();
      extendedSuffixes.apply();
      block.style.setProperty("--sw-tracks", widths.map((width) => `${width}px`).join(" "));
      block.style.setProperty("--sw-min-width", `${inner + 32}px`);
      widths.forEach((width, index) => block.style.setProperty(`--sw-lane-${index}`, `${width}px`));
      for (const { chip, width, shift, ownerX } of chips) {
        chip.style.setProperty("--sw-chip-width", `${width}px`);
        chip.style.setProperty("--sw-chip-shift", `${shift}px`);
        chip.style.setProperty("--sw-owner-x", `${ownerX}px`);
      }
      for (const { svg, length } of arrows) {
        svg.setAttribute("viewBox", `0 0 ${length} 14`);
        const rtl = svg.dataset.swDirection === "rtl";
        const from = rtl ? length : 0,
          to = rtl ? 0 : length;
        const arrow = messageArrow(svg.dataset.swKind, from, to);
        svg.querySelector(".sw-arrow-body")?.setAttribute("d", arrow.body);
        svg.querySelector(".sw-arrow-dash")?.setAttribute("d", arrow.dash);
      }
      revealFocused();
    };
  };

  const measureTimeline = (block: HTMLElement): LayoutMutation => {
    const body = block.querySelector<HTMLElement>(".tl-body,.tl-multi-shell");
    if (!body) return () => {};
    const scroller = block.querySelector<HTMLElement>(".tl-scroll");
    // A deferred descendant can report zero while its block still has a real
    // reading width. Use that width until the scroller participates again.
    const available = scroller?.clientWidth || Math.max(0, block.clientWidth - 2);
    if (!available) return () => {};
    const shared = preparedTimelineLayout(block),
      facts = timelineTextFacts(body, measure),
      label = shared?.labelWidth ?? facts.labelWidth;
    const minimum = body.classList.contains("tl-multi-shell")
      ? parseFloat(block.style.getPropertyValue("--tl-multi-width"))
      : 0;
    const lanes = body.classList.contains("tl-multi-shell")
      ? Number(block.style.getPropertyValue("--tl-lanes")) || 1
      : 1;
    const content =
      shared?.contentWidth ?? timelineContentWidth(available, label, facts.atomWidth, lanes, minimum);
    const rect = body.getBoundingClientRect();
    const sources: { source: HTMLElement; offset: number }[] = [];
    for (const source of body.querySelectorAll<HTMLElement>(".tl-sources")) {
      sources.push({
        source,
        offset: content - 18 - (source.parentElement!.getBoundingClientRect().left - rect.left),
      });
    }
    return () => {
      block.style.setProperty("--tl-label-width", `${label}px`);
      block.style.setProperty("--tl-label-center", `${label / 2}px`);
      block.style.setProperty("--tl-content-width", `${content}px`);
      block.style.setProperty("--tl-source-width", `${shared?.sourceWidth ?? facts.sourceWidth + 24}px`);
      for (const { source, offset } of sources) source.style.setProperty("--tl-source-offset", `${offset}px`);
    };
  };
  return { measureSwimlane, measureTimeline };
}
