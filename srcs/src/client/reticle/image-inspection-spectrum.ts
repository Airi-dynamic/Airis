import { cvTargetViewport } from "../overlay/cv-viewport";
import { tokenCalloutPath, type Bounds, type Rect } from "./reticle-geometry";
import { placeWordCallout, readingObstacles, rectBounds, wordAnnotationBounds } from "./reticle-word-layout";

type Box = [number, number, number, number];
type ScanRegion = { label: string; family: string; box: Box };
type Arrival = {
  region: ScanRegion;
  marker: HTMLElement;
  label: HTMLElement;
  delay: number;
};

const headerHeight = 13;
const svgNamespace = "http://www.w3.org/2000/svg";

const span = (className: string) => {
  const element = document.createElement("span");
  element.className = className;
  return element;
};

export function createImageSpectrum(
  box: HTMLElement,
  image: HTMLImageElement,
  arrivals: Arrival[],
  relations: number,
) {
  const readout = span("reader-image-spectrum");
  readout.setAttribute("aria-hidden", "true");
  const head = span("reader-image-spectrum-head");
  const phase = span("reader-image-spectrum-phase");
  const noun = span("reader-image-spectrum-noun");
  const result = span("reader-image-spectrum-result");
  const plot = span("reader-image-spectrum-plot");
  const bands = span("rt-spectrum-bands");
  const keys = span("rt-spectrum-labels");
  plot.append(bands, keys);
  head.append(phase, noun, result);
  readout.append(head, plot);
  const paths = ["rt-token-leader", "rt-token-progress"].map((className) => {
    const path = document.createElementNS(svgNamespace, "path");
    path.setAttribute("class", className);
    path.setAttribute("pathLength", "1");
    return path;
  });
  const setProgress = (progress: number) => {
    paths[1].style.strokeDasharray = progress + " 2";
  };

  const columns = new Map<
    string,
    { bar: HTMLElement; key: HTMLElement; count: number; smallest: number; largest: number }
  >();
  const steps = arrivals.map((arrival) => {
    const { region } = arrival;
    const name = region.label.trim().toUpperCase();
    let column = columns.get(name);
    if (!column) {
      const bar = span("rt-spectrum-bar reader-image-inspection-marker");
      const key = span("rt-spectrum-key reader-image-inspection-marker");
      bar.dataset.family = key.dataset.family = region.family;
      const hue = [...name].reduce((hash, character) => (hash * 31 + character.charCodeAt(0)) % 43, 0);
      bar.style.setProperty("--image-spectrum-shift", String(hue - 21));
      key.textContent = name;
      bands.append(bar);
      keys.append(key);
      column = { bar, key, count: 0, smallest: Infinity, largest: 0 };
      columns.set(name, column);
    }
    const [left, top, right, bottom] = region.box;
    const size = Math.sqrt(Math.max(0, (right - left) * (bottom - top)));
    column.count++;
    column.smallest = Math.min(column.smallest, size);
    column.largest = Math.max(column.largest, size);
    return { ...arrival, name, column, size };
  });
  const largest = Math.max(1, ...steps.map(({ size }) => size));
  const peak = Math.max(1, ...[...columns.values()].map(({ count }) => count));
  const naturalWidth = [...columns.keys()].reduce(
    (width, key) => width + Math.max(27, key.length * 5 + 7),
    0,
  );
  const names = [...columns.keys()].map((name) => name.split(/\s+/u));
  const shortNames = names.map((parts) => {
    const last = parts.at(-1);
    return names.filter((other) => other.at(-1) === last).length === 1 ? last : parts[0];
  });
  const summary = `${arrivals.length} REGIONS · ${columns.size} CLASSES`;
  const complete = relations ? `${summary} · ${relations} LINKS` : summary;
  readout.title = complete;
  const count = `${arrivals.length} REG / ${columns.size} CLS`;
  let compact = false;
  let frame = 0;
  let current: (typeof steps)[number] | undefined;
  let currentCell: HTMLElement | undefined;
  const highlight = (step?: (typeof steps)[number], cell?: HTMLElement) => {
    for (const node of [current?.marker, current?.label, current?.column.key, currentCell])
      node?.removeAttribute("data-current");
    current = step;
    currentCell = cell;
    for (const node of [current?.marker, current?.label, current?.column.key, currentCell])
      node?.setAttribute("data-current", "");
    noun.textContent = step?.name ?? "";
    if (step) noun.dataset.family = step.region.family;
  };
  noun.classList.add("reader-image-inspection-marker");

  const append = (step: (typeof steps)[number]) => {
    const cell = span("rt-spectrum-cell");
    const { smallest, largest: largestInClass } = step.column;
    const share = step.size / largest;
    // Within each noun, reserve a wider hue range for the size differences.
    const range = largestInClass - smallest;
    const tone = range ? 0.75 * ((step.size - smallest) / range) + 0.25 * share : share;
    cell.style.setProperty("--rt-spectrum-tone", String(tone));
    cell.style.setProperty("--rt-spectrum-frequency", String(share));
    step.column.bar.append(cell);
    return cell;
  };

  const finish = () => {
    highlight();
    phase.textContent = "CV COMPLETE";
    result.textContent = compact ? "" : count;
    setProgress(1);
    delete readout.dataset.scanning;
  };
  const start = () => {
    box.append(readout);
    box.querySelector(".rt-callout")?.append(...paths);
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      for (const step of steps) append(step);
      finish();
      return;
    }
    phase.textContent = "CV SCAN";
    readout.dataset.scanning = "";
    const started = performance.now();
    const duration = (steps.at(-1)?.delay ?? 0) + 218;
    let shown = 0;
    const advance = (now: number) => {
      const elapsed = now - started;
      const first = shown;
      while (shown < steps.length && elapsed >= steps[shown].delay + 68) {
        const step = steps[shown++];
        const cell = append(step);
        if (shown === steps.length || elapsed < steps[shown].delay + 68) highlight(step, cell);
      }
      if (shown !== first) {
        if (!compact) result.textContent = `${shown} / ${steps.length}`;
        setProgress(shown / steps.length);
      }
      if (elapsed < duration) frame = requestAnimationFrame(advance);
      else finish();
    };
    frame = requestAnimationFrame(advance);
  };

  let obstaclesKey = "";
  let obstacles: ReturnType<typeof readingObstacles> = [];
  function place(frame: Rect, bounds: Bounds, clearance: number) {
    const target = image.getBoundingClientRect();
    const area = wordAnnotationBounds(target, bounds);
    // A small image can use the reading space beyond its width. The rail
    // still starts at the image corner and stays clear of the image itself.
    const widthAvailable = Math.max(frame.left + frame.width - area.left, area.right - frame.left) - 28;
    const captionWidth = widthAvailable < 250 ? 77 : widthAvailable < 410 ? 92 : 155;
    const width = Math.min(naturalWidth, widthAvailable - captionWidth);
    const obstacleKey = [area.left, area.top, area.right, area.bottom, target.top, target.bottom]
      .map(Math.round)
      .join(":");
    if (obstaclesKey !== obstacleKey) {
      const article = image.closest("article.content");
      obstacles = article ? readingObstacles(article, area, image) : [];
      obstaclesKey = obstacleKey;
    }
    const panels = [...obstacles];
    const lettering = document.createRange();
    for (const caption of box.querySelectorAll(".rt-label, .rt-status")) {
      lettering.selectNodeContents(caption);
      for (const rect of lettering.getClientRects())
        if (rect.width && rect.height) panels.push({ ...rectBounds(rect), solid: true });
    }
    const seriesAt = (width: number) =>
      width >= Math.max(58, columns.size * 10)
        ? { width, columnWidth: width / columns.size, peak }
        : undefined;
    const visible = cvTargetViewport(image);
    const outsidePanels = [
      ...panels,
      {
        left: Math.max(target.left, visible.left),
        top: Math.max(target.top, visible.top),
        right: Math.min(target.right, visible.right),
        bottom: Math.min(target.bottom, visible.bottom),
        solid: true,
      },
      {
        left: frame.left,
        top: frame.top - 1,
        right: frame.left + frame.width,
        bottom: frame.top + frame.height + 1,
        solid: true,
      },
    ];
    let outside: ReturnType<typeof placeWordCallout>;
    const minimumWidth = Math.max(58, columns.size * 10);
    for (const candidate of new Set([width, width * 0.85, width * 0.7, minimumWidth])) {
      if (candidate > width) continue;
      const series = seriesAt(Math.floor(candidate));
      if (!series) break;
      outside = placeWordCallout(area, outsidePanels, frame, series, captionWidth, headerHeight, "image");
      if (outside?.plot) break;
    }
    const layout = outside?.plot
      ? outside
      : placeWordCallout(area, outsidePanels, frame, undefined, captionWidth, headerHeight, "image");
    readout.hidden = !layout;
    if (!layout) {
      for (const path of paths) path.removeAttribute("d");
      return;
    }
    const line = tokenCalloutPath(frame, layout.joint, layout.end, clearance, layout.corner);
    for (const [index, path] of paths.entries()) {
      path.setAttribute("d", line);
      path.style.opacity = String((layout.railOpacity ?? 1) * (index === 0 ? 0.38 : 1));
    }
    compact = captionWidth < 120;
    result.hidden = compact;
    if (!readout.hasAttribute("data-scanning") && result.textContent !== count) result.textContent = count;
    Object.assign(head.style, {
      left: layout.caption.left - frame.left + "px",
      top: layout.caption.top - frame.top + "px",
      width: layout.caption.width + "px",
      opacity: String(layout.caption.opacity ?? 1),
    });
    const chart = layout.plot;
    plot.hidden = !chart;
    if (!chart) return;
    Object.assign(plot.style, {
      left: chart.left - frame.left + "px",
      top: chart.top - frame.top + "px",
      width: chart.width + "px",
      height: chart.height + "px",
    });
    plot.style.setProperty("--rt-spectrum-rows", String(chart.rows));
    plot.style.setProperty("--rt-spectrum-cells-per-row", String(chart.cellsPerRow));
    plot.style.setProperty("--rt-spectrum-bands-opacity", String(chart.bandsOpacity));
    plot.style.setProperty("--rt-spectrum-labels-opacity", String(chart.labelsOpacity));
    const compressed = chart.width < naturalWidth;
    const widths = [...columns].map(([name, { key }], index) => {
      const short = shortNames[index];
      const label =
        compressed && short && shortNames.indexOf(short) === shortNames.lastIndexOf(short) ? short : name;
      if (key.textContent !== label) key.textContent = label;
      return `minmax(0, ${Math.max(5, label.length + 1)}fr)`;
    });
    plot.style.setProperty("--rt-spectrum-columns", widths.join(" "));
  }

  return {
    place,
    start,
    stop() {
      cancelAnimationFrame(frame);
      readout.remove();
      for (const path of paths) path.remove();
    },
  };
}
