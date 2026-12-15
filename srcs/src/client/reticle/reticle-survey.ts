import { DEFAULTS } from "../reader/preferences/defaults";
import { cvContentViewport, cvElementViewport, cvFigureViewport } from "../overlay/cv-viewport";
import type { ReaderRect } from "../reading/layout/reader-geometry";
import { readerTargetKind } from "../reader/navigation/reader-target";
import { $ } from "../util";
import type { Observation } from "./reticle-behavior";
import { createReticleSamplePool } from "./reticle-sample-pool";
import { reticleTargetRect, tooLarge } from "./reticle-target-geometry";
import { labelFor } from "./reticle-targets";

const rc = DEFAULTS.reticleBehavior;
export function createReticleSurvey(
  pick: (element: Element | null) => Element | null,
  screenViewport: () => ReaderRect,
) {
  const contentWrap = $("content-wrap");
  const leftPane = $("pane-left");
  const rightPane = $("pane-right");
  const contentViewport = () => cvContentViewport(screenViewport());
  const elementViewport = (element: HTMLElement) => cvElementViewport(element, screenViewport());
  const figureViewport = (element: HTMLElement) => cvFigureViewport(element, screenViewport());
  let explorationSampleSerial = 0;
  const explorationSamples = createReticleSamplePool<Observation<Element>>();
  let explorationBounds: ReaderRect | null = null;
  const invalidateExploration = () => {
    explorationSamples.invalidate();
    explorationBounds = null;
  };

  const viewport = (cursorX: number, cursorY: number, figure: HTMLElement | null) => {
    if (explorationBounds) return explorationBounds;
    if (figure) return (explorationBounds = figureViewport(figure));
    const containsPointer = (element: HTMLElement | null) => {
      if (!element) return false;
      const r = element.getBoundingClientRect();
      return cursorX >= r.left && cursorX <= r.right && cursorY >= r.top && cursorY <= r.bottom;
    };
    return (explorationBounds = containsPointer(leftPane)
      ? elementViewport(leftPane!)
      : containsPointer(rightPane)
        ? elementViewport(rightPane!)
        : contentWrap
          ? contentViewport()
          : screenViewport());
  };
  const observationCluster = (element: Element) => {
    const section = element.closest<HTMLElement>(".section-head,.structured-section,[data-section-id]");
    if (section) return section.id || section.dataset.sectionHead || section.dataset.sectionId || "section";
    if (leftPane?.contains(element)) return "left-pane";
    if (rightPane?.contains(element)) return "right-pane";
    return "content";
  };
  /** A decision samples only the pointer leash; no viewport-scale excursions. */

  const sample = (
    radius: number,
    bounds: ReaderRect,
    cursorX: number,
    cursorY: number,
  ): Observation<Element>[] => {
    const c = rc.autonomy;
    if (bounds.right - bounds.left < rc.freeSize.widthPx || bounds.bottom - bounds.top < rc.freeSize.heightPx)
      return [];
    const insetX = rc.freeSize.widthPx / 2 + 14,
      insetY = rc.freeSize.heightPx / 2 + 14;
    const left = bounds.left + insetX,
      right = bounds.right - insetX;
    const top = bounds.top + insetY,
      bottom = bounds.bottom - insetY;
    const home = {
      x: Math.max(left, Math.min(right, cursorX)),
      y: Math.max(top, Math.min(bottom, cursorY)),
    };
    const sectorOf = (x: number, y: number) => {
      const angle = (Math.atan2(y - home.y, x - home.x) + Math.PI * 2) % (Math.PI * 2);
      return Math.floor(angle / ((Math.PI * 2) / c.sectorCount)) % c.sectorCount;
    };
    const addField = (x: number, y: number, key: string): Observation<Element> => ({
      key,
      target: null,
      rect: { left: x - 1, top: y - 1, width: 2, height: 2 },
      point: {
        x: x - rc.freeSize.widthPx / 2,
        y: y - rc.freeSize.heightPx / 2,
      },
      label: "LOCAL FIELD",
      distance: Math.hypot(x - home.x, y - home.y),
      kind: "field",
      cluster: "pointer-field",
      sector: sectorOf(x, y),
    });
    const add = (rawX: number, rawY: number, index: number): Observation<Element> => {
      const x = Math.max(left, Math.min(right, rawX)),
        y = Math.max(top, Math.min(bottom, rawY));
      const raw = document.elementFromPoint(x, y),
        element = pick(raw);
      if (
        element &&
        !element.closest("[hidden],button,input,textarea,select") &&
        (contentWrap?.contains(element) || leftPane?.contains(element) || rightPane?.contains(element))
      ) {
        const r = reticleTargetRect(element);
        const visible =
          r.width > 0 &&
          r.height > 0 &&
          r.right > bounds.left &&
          r.left < bounds.right &&
          r.bottom > bounds.top &&
          r.top < bounds.bottom;
        if (visible && !tooLarge(r)) {
          const center = { x: r.left + r.width / 2, y: r.top + r.height / 2 },
            offset = { x: center.x - home.x, y: center.y - home.y };
          const distance = Math.hypot(offset.x, offset.y),
            limit = radius * 0.88,
            scale = distance > limit ? limit / distance : 1;
          const destination = {
            x: home.x + offset.x * scale,
            y: home.y + offset.y * scale,
          };
          return {
            key: element,
            target: element,
            rect: {
              left: r.left,
              top: r.top,
              width: r.width,
              height: r.height,
            },
            point: {
              x: destination.x - rc.freeSize.widthPx / 2,
              y: destination.y - rc.freeSize.heightPx / 2,
            },
            label: labelFor(element),
            distance: Math.min(distance, limit),
            kind: readerTargetKind(element),
            cluster: observationCluster(element),
            sector: sectorOf(destination.x, destination.y),
          };
        }
      }
      const key = `field:${index}:${Math.round(x / 18)}:${Math.round(y / 18)}`;
      return addField(x, y, key);
    };
    const samples = explorationSamples.next(
      Array.from({ length: c.candidateSampleCount }, (_, i) => (turn: number) => {
        const angle = (i + turn * 0.61) * 2.3999632297;
        const sampleRadius = radius * (0.2 + 0.7 * Math.sqrt((i + 1) / c.candidateSampleCount));
        return add(home.x + Math.cos(angle) * sampleRadius, home.y + Math.sin(angle) * sampleRadius, i);
      }),
    );
    const found = new Map<Element | string, Observation<Element>>(
      samples
        .filter(
          (sample) => !sample.target || (sample.target.isConnected && !sample.target.closest("[hidden]")),
        )
        .map((sample) => [sample.key, sample]),
    );
    /* DOM 去重或宽元素的中心点可能吞掉某个方向。无需再做命中测试，直接为
       几何上确实可达、但当前没有候选的扇区补一个空间探测点。 */
    const present = new Set([...found.values()].map((item) => item.sector));
    for (let sector = 0; sector < c.sectorCount; sector++)
      if (!present.has(sector)) {
        const angle = ((sector + 0.5) * Math.PI * 2) / c.sectorCount;
        const x = Math.max(left, Math.min(right, home.x + Math.cos(angle) * radius * 0.62));
        const y = Math.max(top, Math.min(bottom, home.y + Math.sin(angle) * radius * 0.62));
        if (sectorOf(x, y) === sector) {
          const sample = addField(x, y, `balance:${explorationSampleSerial}:${sector}`);
          found.set(sample.key, sample);
        }
      }
    explorationSampleSerial = (explorationSampleSerial + 1) % 97;
    return [...found.values()];
  };

  return { invalidate: invalidateExploration, viewport, sample };
}
