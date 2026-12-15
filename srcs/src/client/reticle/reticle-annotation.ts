import { PUBLIC_CONFIG } from "../../shared/public-config";
import { calloutGeometry, rulerPath, tokenCalloutPath, type Rect, type Bounds } from "./reticle-geometry";
import {
  placeWordCallout,
  type WordCallout,
  readingObstacles,
  rectBounds,
  wordAnnotationBounds,
  wordLabelHeight,
  type WordObstacle,
  type WordPlot,
} from "./reticle-word-layout";
import { createWordLinks, type WordHit, type WordSample, type WordTone } from "./reticle-word-links";
import { wordClassLabels } from "./word-classes";
import { obstructionBeaconRadius } from "../overlay/obstruction-beacon";
import { cvTargetViewport } from "../overlay/cv-viewport";
import { intersectViewport } from "../reading/layout/visible-viewport";

const svgNS = "http://www.w3.org/2000/svg";
const scanLabels = {
  running: "TOKENIZING",
  analyzing: "TOKENIZING",
  done: "TOKENIZED",
  pairing: "PAIR SCAN",
  paired: "",
};
type WordColumn = { element: HTMLElement; count: number };

function fillWordColumn({ element, count }: WordColumn, tones: WordTone[]) {
  for (let filled = element.childElementCount; filled < count; filled++) {
    const { hue, frequency } = tones[filled];
    const cell = document.createElement("span");
    cell.className = "rt-spectrum-cell";
    cell.style.setProperty("--rt-spectrum-tone", String(hue));
    cell.style.setProperty("--rt-spectrum-frequency", String(frequency));
    element.append(cell);
  }
}

const svgPath = (className: string) => {
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("class", className);
  const path = document.createElementNS(svgNS, "path");
  svg.append(path);
  return { svg, path };
};

/** Shared presentation only: never selects a target or changes lock state. */
export function createAnnotationView(box: HTMLElement, showTokenScan = false) {
  const hasBeacons = Boolean(box.querySelector(".reticle-corner-beacons"));
  const label = box.querySelector<HTMLElement>(".rt-label")!;
  const status = box.querySelector<HTMLElement>(".rt-status")!;
  const paths = box.querySelectorAll<SVGPathElement>(".rt-callout path");
  const token = showTokenScan ? document.createElement("span") : null;
  const chart = showTokenScan ? document.createElement("span") : null;
  const spectrum = chart ? document.createElement("span") : null;
  const spectrumLabels = chart ? document.createElement("span") : null;
  const wordLinks = showTokenScan ? createWordLinks(box) : null;
  const columns = new Map<WordSample, WordColumn>();
  let plotWidth = 0;
  let compactTracks: number[] = [];
  let peakCount = 2;
  let scanTarget: Element | undefined;
  let activeHit: WordHit | null = null;
  let activeCell: Element | null = null;
  let obstaclesKey = "";
  let obstacles: WordObstacle[] = [];
  let wordSourceArea: Bounds | undefined;
  let wordPlot: WordPlot | undefined;
  if (token) {
    token.className = "rt-token-status";
    token.hidden = true;
    box.append(token);
  }
  if (chart && spectrum && spectrumLabels) {
    chart.className = "rt-token-spectrum";
    chart.hidden = true;
    chart.style.setProperty("--rt-spectrum-key-height", wordLabelHeight + "px");
    spectrum.className = "rt-spectrum-bands";
    spectrumLabels.className = "rt-spectrum-labels";
    chart.append(spectrum, spectrumLabels);
    box.append(chart);
  }
  const captions = token ? [label, status, token] : [label, status];
  const tokenPaths = token
    ? ["rt-token-leader", "rt-token-progress", "rt-token-leader"].map((name) => {
        const path = document.createElementNS(svgNS, "path");
        path.setAttribute("class", name);
        path.setAttribute("pathLength", "1");
        box.querySelector(".rt-callout")!.append(path);
        return path;
      })
    : [];
  const ruler = svgPath("rt-ruler");
  box.append(ruler.svg);
  const canvas = document.createElement("canvas"),
    context = canvas.getContext("2d");
  let fonts: string[] = [],
    heights: number[] = [],
    widths: number[] = [],
    spacing: number[] = [],
    insets: number[] = [],
    previousText = "",
    lastGeometry = "",
    lastRuler = "";
  let callouts: ReturnType<typeof calloutGeometry> = [];
  let codeCaption: WordCallout | undefined;
  let lastFrame: Rect | undefined;
  let lastBounds: Bounds | undefined;
  let imageScan: ((frame: Rect, bounds: Bounds, clearance: number) => void) | null = null;
  const invalidate = () => {
    previousText = "";
    fonts = [];
    lastGeometry = "";
    obstaclesKey = "";
    plotWidth = 0;
  };
  const measureSpectrum = () => {
    if (!chart || !spectrumLabels?.firstElementChild || plotWidth) return plotWidth;
    const keyStyle = getComputedStyle(spectrumLabels.firstElementChild);
    const { fontFamily } = keyStyle;
    const labels = [...spectrumLabels.children].map((key) => key.textContent ?? "");
    if (context) context.font = `${keyStyle.getPropertyValue("--rt-spectrum-key-size").trim()} ${fontFamily}`;
    const labelWidths = labels.map((text) => context?.measureText(text).width ?? text.length * 5.5);
    const columnWidth = Math.ceil(Math.max(...labelWidths)) + 2;
    plotWidth = columns.size * columnWidth;
    if (context) context.font = `8px ${fontFamily}`;
    compactTracks = labels.map((text) => Math.ceil(context?.measureText(text).width ?? text.length * 5) + 3);
    return plotWidth;
  };
  const renderWordLinks = () => {
    const cell =
      wordPlot && activeHit
        ? columns.get(activeHit.sample)?.element.children.item(activeHit.count - 1)
        : null;
    if (activeCell !== cell) {
      activeCell?.removeAttribute("data-current");
      activeCell = cell ?? null;
      activeCell?.setAttribute("data-current", "");
    }
    if (!activeHit || !wordSourceArea || !wordLinks) {
      wordLinks?.clear();
      return;
    }
    const destination = activeCell?.getBoundingClientRect();
    wordLinks.render(activeHit, wordSourceArea, destination);
  };
  const renderWordScan = (frame: Rect, bounds: Bounds, target: DOMRect, clearance: number) => {
    if (!token || !chart || !scanTarget) return;
    // The spectrum may use surrounding whitespace. Only the visible part
    // of the locked target can supply a word endpoint.
    const annotationArea = wordAnnotationBounds(target, bounds);
    wordSourceArea = intersectViewport(target, cvTargetViewport(scanTarget));
    const article = scanTarget.closest("article.content");
    const key = [...Object.values(annotationArea), ...Object.values(rectBounds(target))]
      .map((n) => n.toFixed(1))
      .join(":");
    if (key !== obstaclesKey) {
      obstacles = article ? readingObstacles(article, annotationArea) : [];
      obstaclesKey = key;
    }
    const range = document.createRange();
    const panels = [...obstacles];
    for (const marker of [label, status]) {
      range.selectNodeContents(marker);
      for (const rect of range.getClientRects())
        if (rect.width && rect.height) panels.push({ ...rectBounds(rect), solid: true });
    }
    const series =
      plotWidth && compactTracks.length
        ? {
            width: plotWidth,
            columnWidth: plotWidth / columns.size,
            peak: peakCount,
            compact: {
              width: compactTracks.reduce((sum, width) => sum + width, 0),
              columnWidth: Math.min(...compactTracks),
            },
          }
        : undefined;
    const layout =
      codeCaption ?? placeWordCallout(annotationArea, panels, frame, series, widths[2], heights[2]);
    wordPlot = layout?.plot;
    chart.hidden = !wordPlot;
    if (wordPlot) {
      chart.dataset.mode = wordPlot.mode;
      chart.toggleAttribute("data-narrow-labels", wordPlot.narrowLabels);
      chart.style.setProperty(
        "--rt-spectrum-columns",
        wordPlot.narrowLabels
          ? compactTracks.map((width) => width + "px").join(" ")
          : `repeat(${columns.size}, ${wordPlot.width / columns.size}px)`,
      );
      chart.style.setProperty("--rt-spectrum-cells-per-row", String(wordPlot.cellsPerRow));
      chart.style.setProperty("--rt-spectrum-rows", String(wordPlot.rows));
      chart.style.setProperty("--rt-spectrum-bands-opacity", String(wordPlot.bandsOpacity));
      chart.style.setProperty("--rt-spectrum-labels-opacity", String(wordPlot.labelsOpacity));
      Object.assign(chart.style, {
        left: wordPlot.left - frame.left + "px",
        top: wordPlot.top - frame.top + "px",
        width: wordPlot.width + "px",
        height: wordPlot.height + "px",
      });
      for (const [sample, column] of columns) fillWordColumn(column, sample.tones);
    } else delete chart.dataset.mode;
    const line = layout ? tokenCalloutPath(frame, layout.joint, layout.end, clearance, layout.corner) : "";
    box.style.setProperty("--rt-token-rail-opacity", String(layout?.railOpacity ?? 1));
    tokenPaths[0]?.setAttribute("d", line);
    tokenPaths[1]?.setAttribute("d", line);
    const secondary = layout?.captionRail;
    tokenPaths[2]?.setAttribute(
      "d",
      secondary ? tokenCalloutPath(frame, secondary.joint, secondary.end, clearance, secondary.corner) : "",
    );
    if (tokenPaths[2])
      tokenPaths[2].style.setProperty("--rt-token-rail-opacity", String(secondary?.railOpacity ?? 1));
    const caption = layout?.caption;
    token.toggleAttribute("data-unplaced", !caption);
    const captionOpacity = caption?.opacity ?? 1;
    token.toggleAttribute("data-muted", captionOpacity < 1);
    token.style.opacity = String(captionOpacity);
    if (caption) {
      // The box is sized for the longest phase. Keep the shorter phases against the elbow.
      const lower = (layout.captionRail ?? layout).corner === "bottom-left";
      Object.assign(token.style, {
        left: caption.left - frame.left + "px",
        top: caption.top - frame.top + "px",
        width: caption.width + "px",
        textAlign: lower ? "left" : "right",
      });
    }
    renderWordLinks();
  };
  const render = (frame: Rect, bounds: Bounds) => {
    const clearance = hasBeacons && !box.hasAttribute("data-beacons-off") ? obstructionBeaconRadius : 0;
    lastFrame = frame;
    lastBounds = bounds;
    const text = captions.map((node) => (node.hidden ? "" : (node.textContent ?? "")));
    const key = text.join("\n");
    if (!fonts.length) {
      const styles = captions.map((node) => getComputedStyle(node));
      fonts = styles.map((s) => `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`);
      heights = styles.map((s, i) => {
        const node = captions[i];
        const box = node.getBoundingClientRect();
        const padding = [s.paddingTop, s.paddingBottom, s.borderTopWidth, s.borderBottomWidth].reduce(
          (n, v) => n + (parseFloat(v) || 0),
          0,
        );
        return Math.max(box.height, (parseFloat(s.lineHeight) || parseFloat(s.fontSize) * 1.4) + padding);
      });
      spacing = styles.map((s) => parseFloat(s.letterSpacing) || 0);
      insets = styles.map((s) =>
        [s.paddingLeft, s.paddingRight, s.borderLeftWidth, s.borderRightWidth].reduce(
          (n, v) => n + (parseFloat(v) || 0),
          0,
        ),
      );
    }
    if (previousText !== key || !widths.length) {
      widths = text.map((value, i) => {
        if (i === 2 && !value) return 0;
        if (context) context.font = fonts[i];
        const measured = i === 2 ? "TOKENIZING" : value;
        return Math.max(
          i === 2 ? 0 : PUBLIC_CONFIG.appearance.cv.callout.minLengthPx,
          (context?.measureText(measured).width ?? measured.length * 7) +
            spacing[i] * measured.length +
            insets[i] +
            (i === 2 ? 3 : 1),
        );
      });
      previousText = key;
    }
    const target = scanTarget?.getBoundingClientRect();
    const geometryKey = [
      frame.left,
      frame.top,
      frame.width,
      frame.height,
      bounds.left,
      bounds.top,
      bounds.right,
      bounds.bottom,
      measureSpectrum(),
      clearance,
      ...(target ? [target.left, target.top, target.right, target.bottom] : []),
      ...widths,
      ...heights,
    ]
      .map((n) => n.toFixed(1))
      .join(":");
    if (lastGeometry !== geometryKey) {
      const height = Math.max(heights[0], heights[1]);
      const source = scanTarget instanceof HTMLPreElement && target;
      // A sticky overview owns the area above the clipped source. Reserve
      // that band for its interactive arcs, including on a narrow phone.
      const available = source && source.top < frame.top - 1 ? { ...bounds, top: frame.top } : bounds;
      callouts = calloutGeometry(frame, available, widths, height, clearance);
      // A direct lock on the pre puts the DSL header just outside the frame.
      // Route captions through the padding above the first line instead.
      codeCaption = undefined;
      if (source && source.top >= frame.top - 1) {
        const inside = { ...bounds, top: frame.top, bottom: frame.top + frame.height };
        callouts[0] = calloutGeometry(frame, inside, widths, height, clearance)[0];
        const joint = { x: frame.left + frame.width - 18, y: frame.top + height + 2 };
        const start = joint.x - widths[1];
        const end = start - widths[2] - 10;
        if (end > frame.left + callouts[0].width + 24) {
          callouts[1] = {
            left: start - frame.left,
            top: 0,
            width: widths[1],
            path: tokenCalloutPath(frame, joint, start, clearance),
          };
          codeCaption = {
            joint,
            end,
            caption: { left: end, top: frame.top, width: widths[2], height: heights[2] },
          };
        }
      }
      callouts.forEach((value, i) => {
        // A translation normally leaves the frame-relative leader unchanged.
        const path = paths[i];
        if (path && path.getAttribute("d") !== value.path) path.setAttribute("d", value.path);
        const node = captions[i];
        Object.assign(node.style, {
          left: value.left + "px",
          top: value.top + "px",
          width: value.width + "px",
          right: "auto",
          bottom: "auto",
        });
      });
      if (token && widths[2] && target) renderWordScan(frame, bounds, target, clearance);
      else for (const path of tokenPaths) path.removeAttribute("d");
      imageScan?.(frame, bounds, clearance);
      lastGeometry = geometryKey;
    }
    const rulerKey = frame.width.toFixed(1) + ":" + frame.height.toFixed(1);
    if (lastRuler !== rulerKey) {
      ruler.path.setAttribute("d", rulerPath(frame.width, frame.height));
      lastRuler = rulerKey;
    }
  };
  const observeWordLayout = showTokenScan
    ? new ResizeObserver(() => {
        obstaclesKey = "";
        lastGeometry = "";
        if (lastFrame && lastBounds) render(lastFrame, lastBounds);
      })
    : null;
  const setTokenScan = (
    phase: keyof typeof scanLabels | null,
    progress = 0,
    classes: WordSample[] = [],
    target?: Element,
  ) => {
    if (!token) return;
    if (phase) tokenPaths[1].style.setProperty("--cv-token-progress", String(progress));
    if (box.dataset.tokenScan === (phase ?? undefined)) return;
    token.hidden = !phase || !scanLabels[phase];
    if (target !== scanTarget) {
      observeWordLayout?.disconnect();
      const article = target?.closest("article.content");
      if (article) observeWordLayout?.observe(article);
    }
    scanTarget = target;
    obstaclesKey = "";
    if (chart && spectrum && spectrumLabels) {
      chart.hidden = true;
      wordPlot = undefined;
      plotWidth = 0;
      columns.clear();
      peakCount = Math.max(1, ...classes.map(({ tones }) => tones.length));
      const keys = classes.map((sample) => {
        const bar = document.createElement("span");
        bar.className = "rt-spectrum-bar";
        bar.dataset.wordClass = sample.kind;
        columns.set(sample, { element: bar, count: 0 });
        const key = document.createElement("span");
        key.className = "rt-spectrum-key";
        key.dataset.wordClass = sample.kind;
        key.textContent = wordClassLabels[sample.kind];
        return key;
      });
      spectrum.replaceChildren(...[...columns.values()].map(({ element }) => element));
      spectrumLabels.replaceChildren(...keys);
    }

    if (phase) {
      token.textContent = scanLabels[phase];
      box.dataset.tokenScan = phase;
    } else {
      tokenPaths[1].style.removeProperty("--cv-token-progress");
      delete box.dataset.tokenScan;
      wordLinks?.clear();
    }
    if (lastFrame && lastBounds) render(lastFrame, lastBounds);
  };
  const setTokenSample = (hit: WordHit | null, spotlight = true) => {
    const column = hit ? columns.get(hit.sample) : undefined;
    if (hit && column) {
      column.count = hit.count;
      if (wordPlot) fillWordColumn(column, hit.sample.tones);
    }
    if (!spotlight) return;
    activeHit = hit;
    box.toggleAttribute("data-pos-scanning", Boolean(hit));
    if (token && box.dataset.tokenScan === "done") {
      const caption = activeHit ? "POS SCAN" : "TOKENIZED";
      if (token.textContent !== caption) token.textContent = caption;
    }
    renderWordLinks();
  };
  document.fonts?.ready.then(invalidate);
  const setImageScan = (scan: typeof imageScan) => {
    imageScan = scan;
    if (!scan || !lastFrame || !lastBounds) return;
    lastGeometry = "";
    render(lastFrame, lastBounds);
  };
  return { render, invalidate, setTokenScan, setTokenSample, setImageScan };
}
/** Search gets the same elements, not a clone of an unrelated interaction state. */
export function createSearchAnnotation() {
  const box = document.createElement("div");
  box.className = "reticle search-reticle on locked";
  box.dataset.cvState = "locked";
  box.setAttribute("aria-hidden", "true");
  box.innerHTML =
    '<i class="rt-frame"></i><i class="rt-c rt-tl"></i><i class="rt-c rt-tr"></i><i class="rt-c rt-bl"></i><i class="rt-c rt-br"></i><span class="rt-label">SEARCH RESULT</span><svg class="rt-callout"><path></path><path></path></svg><span class="rt-status">FOCUS</span>';
  const links = svgPath("reticle-links search-links on is-locked");
  const heads = document.createElementNS(svgNS, "path");
  heads.setAttribute("class", "rt-arrowheads");
  links.svg.append(heads);
  links.svg.setAttribute("aria-hidden", "true");
  const view = createAnnotationView(box);
  return { box, links: links.svg, path: links.path, heads, view };
}
