import { DEFAULTS } from "../reader/preferences/defaults";
import { settleLayout } from "../reader/presence";
import { waitForLayoutFonts } from "../reading/layout/layout-font-readiness";
import { observeDeferredVisualLayouts, partitionVisualLayouts } from "../reading/layout/deferred-layout";
import { chooseChainRows } from "../../shared/figures/chain-row-layout.mjs";
import { FigureLanes } from "../../shared/figures/figure-lanes.mjs";

type Annotation = { sources: Array<{ location: string; note?: string }>; note?: string };
type ChainStep = { id: string; label: string; hot: boolean; annotations: Annotation; order: number };
type ChainLink = {
  id: string;
  source: string;
  target: string;
  arrow: "->" | "=>" | "-->";
  kind: "normal" | "emphasis" | "weak";
  label: string;
  hot: boolean;
  annotations: Annotation;
  order: number;
};
type ChainSpan = {
  id: string;
  start: string;
  end: string;
  startIndex: number;
  endIndex: number;
  label: string;
  hot: boolean;
  annotations: Annotation;
};
type ChainPath = {
  id: string;
  label: string;
  steps: ChainStep[];
  links: ChainLink[];
  spans: ChainSpan[];
  breakAfter: string[];
};
type ChainSpec = { version: number; title: string; paths: ChainPath[] };
type Box = { x: number; y: number; w: number; h: number; row: number };
type Row = {
  start: number;
  end: number;
  width: number;
  direction: 1 | -1;
  y: number;
  height: number;
  topPad: number;
  aboveSpan: number;
  contentTop: number;
  contentBottom: number;
};

const ch = DEFAULTS.chain;
const SVG_NS = "http://www.w3.org/2000/svg";

class ChainController {
  readonly figure: HTMLElement;
  private spec: ChainSpec;
  private observer: ResizeObserver | null = null;
  private frame = 0;
  private signature = "";
  private events = new AbortController();
  private attention: { pointer: Element | null; focus: Element | null } = { pointer: null, focus: null };
  private activeMarks = new Set<Element>();
  private relatedSteps = new Set<HTMLElement>();

  constructor(
    figure: HTMLElement,
    private readonly once = false,
  ) {
    this.figure = figure;
    const source = figure.querySelector<HTMLScriptElement>(".ch-spec")?.textContent ?? "{}";
    this.spec = JSON.parse(source) as ChainSpec;
    if (!once) this.bindHighlighting();
  }

  private step(path: HTMLElement, id: string): HTMLElement {
    const element = path.querySelector<HTMLElement>(`[data-ch-step="${CSS.escape(id)}"]`);
    if (!element) throw new Error(`chain step DOM 缺失: ${id}`);
    return element;
  }

  private linkLabel(path: HTMLElement, id: string): HTMLElement | null {
    return path.querySelector<HTMLElement>(`[data-ch-link-label="${CSS.escape(id)}"]`);
  }

  private spanLabel(path: HTMLElement, id: string): HTMLElement | null {
    return path.querySelector<HTMLElement>(`[data-ch-span-label="${CSS.escape(id)}"]`);
  }

  private chooseRows(path: ChainPath, widths: number[], linkGaps: number[], available: number): Row[] {
    return chooseChainRows(path, widths, linkGaps, available, ch.penalties).map(
      ([start, end, width], index) => ({
        start,
        end,
        width,
        direction: index % 2 === 0 ? 1 : -1,
        y: 0,
        height: 0,
        topPad: 0,
        aboveSpan: 0,
        contentTop: 0,
        contentBottom: 0,
      }),
    );
  }

  private svgPath(
    layer: SVGGElement,
    d: string,
    cls: string,
    dataName: string,
    dataValue: string,
    marker = "",
  ) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    path.setAttribute("class", cls);
    path.dataset[dataName] = dataValue;
    if (marker) path.setAttribute("marker-end", `url(#${marker})`);
    layer.append(path);
    return path;
  }

  private layoutPath(pathSpec: ChainPath, pathElement: HTMLElement): void {
    const viewport = pathElement.querySelector<HTMLElement>(".ch-viewport");
    const canvas = pathElement.querySelector<HTMLElement>(".ch-canvas");
    const svg = pathElement.querySelector<SVGSVGElement>(".ch-svg");
    const linkLayer = pathElement.querySelector<SVGGElement>(".ch-link-layer");
    const spanLayer = pathElement.querySelector<SVGGElement>(".ch-span-layer");
    if (!viewport || !canvas || !svg || !linkLayer || !spanLayer) return;
    const side = 30;
    const outer = Math.max(220, viewport.clientWidth - 2);
    canvas.style.width = `${outer}px`;
    const nodes = pathSpec.steps.map((step) => this.step(pathElement, step.id));
    const nodeWidths = nodes.map((node) => Math.ceil(node.offsetWidth));
    const nodeHeights = nodes.map((node) => Math.ceil(node.offsetHeight));
    const labels = pathSpec.links.map((link) => this.linkLabel(pathElement, link.id));
    const labelWidths = labels.map((label) => (label ? Math.ceil(label.offsetWidth) : 0));
    const labelHeights = labels.map((label) => (label ? Math.ceil(label.offsetHeight) : 0));
    const spanLabels = pathSpec.spans.map((span) => this.spanLabel(pathElement, span.id));
    const spanLabelHeights = spanLabels.map((label) => (label ? Math.ceil(label.offsetHeight) : 0));
    const linkGaps = labelWidths.map((width) => Math.max(ch.labelMinGap, width + 24));
    const available = Math.max(120, outer - side * 2);
    const rows = this.chooseRows(pathSpec, nodeWidths, linkGaps, available);
    const workWidth = rows.reduce((maximum, row) => Math.max(maximum, row.width), 0);
    const canvasWidth = Math.max(side * 2, workWidth + side * 2);
    canvas.style.width = `${canvasWidth}px`;

    /* 节点上方那条带子只在本行的 link 都没有标签时才是空的；有标签时区间括号会和标签
       抢同一段间距，反而更难读。所以「可用上方」是按行判定的事实，不是按图枚举。 */
    const rowLabels = [0];
    for (const row of rows) {
      let labeled = false;
      for (let index = row.start; index < row.end; index++) if (labelHeights[index] > 0) labeled = true;
      rowLabels.push(rowLabels[rowLabels.length - 1] + Number(labeled));
    }
    const rowAt = (step: number) => {
      let from = 0,
        to = rows.length - 1;
      while (from < to) {
        const middle = from + Math.floor((to - from) / 2);
        if (rows[middle].end < step) from = middle + 1;
        else to = middle;
      }
      return from;
    };
    /* 区间车道：只往下叠时，共享端点的相邻区间（a..b 与 b..c）被迫一层层下沉，读者
       无从判断哪条括号配哪个标签。两侧都能放之后，同一层放不下的区间优先翻到对侧，
       而不是继续往下加一层。 */
    const spanLevels: number[] = [];
    const spanSides: Array<1 | -1> = [];
    const belowEnds = new FigureLanes();
    const aboveEnds = new FigureLanes();
    let bandSize = 1;
    while (bandSize < rows.length) bandSize *= 2;
    const belowBands: number[] = Array(bandSize * 2).fill(0),
      aboveBands: number[] = Array(bandSize * 2).fill(0);
    const reserveBand = (bands: number[], first: number, last: number, level: number) => {
      let from = first + bandSize,
        to = last + bandSize + 1;
      while (from < to) {
        if (from % 2) {
          bands[from] = Math.max(bands[from], level + 1);
          from++;
        }
        if (to % 2) {
          to--;
          bands[to] = Math.max(bands[to], level + 1);
        }
        from = Math.floor(from / 2);
        to = Math.floor(to / 2);
      }
    };
    pathSpec.spans
      .map((span, index) => ({ span, index }))
      .sort(
        (left, right) =>
          left.span.startIndex - right.span.startIndex || left.span.endIndex - right.span.endIndex,
      )
      .forEach(({ span, index: spanIndex }) => {
        // 端点相同也算占用（> 而非 >=），否则两条括号会在共享节点处首尾相接连成一条。
        const first = rowAt(span.startIndex),
          last = rowAt(span.endIndex),
          aboveUsable = rowLabels[last + 1] === rowLabels[first];
        const below = belowEnds.find(span.startIndex, true);
        const above = aboveUsable ? aboveEnds.find(span.startIndex, true) : Infinity;
        const side: 1 | -1 = above < below ? -1 : 1;
        spanSides[spanIndex] = side;
        const level = (side === -1 ? aboveEnds : belowEnds).place(span.startIndex, span.endIndex, true);
        spanLevels[spanIndex] = level;
        reserveBand(side === -1 ? aboveBands : belowBands, first, last, level);
      });
    for (const bands of [aboveBands, belowBands])
      for (let at = 1; at < bandSize; at++) {
        bands[at * 2] = Math.max(bands[at * 2], bands[at]);
        bands[at * 2 + 1] = Math.max(bands[at * 2 + 1], bands[at]);
      }
    const spanLaneHeight = spanLabelHeights.reduce(
      (maximum, height) => Math.max(maximum, height + 10),
      ch.lane,
    );
    const laneBand = (rowIndex: number, side: 1 | -1) => {
      const count = (side === -1 ? aboveBands : belowBands)[bandSize + rowIndex];
      return count ? count * spanLaneHeight + 8 : 0;
    };
    const boxes = new Map<string, Box>();
    let y = 10;
    rows.forEach((row, rowIndex) => {
      let topPad = 8,
        maxNodeHeight = 0;
      for (let index = row.start; index < row.end; index++)
        topPad = Math.max(topPad, labelHeights[index] + 9);
      for (let index = row.start; index <= row.end; index++)
        maxNodeHeight = Math.max(maxNodeHeight, nodeHeights[index]);
      const aboveSpan = laneBand(rowIndex, -1);
      row.y = y;
      row.topPad = topPad;
      row.aboveSpan = aboveSpan;
      row.contentTop = y + aboveSpan + topPad;
      row.contentBottom = row.contentTop + maxNodeHeight;
      row.height = aboveSpan + topPad + maxNodeHeight + laneBand(rowIndex, 1);
      let x = row.direction === 1 ? side : canvasWidth - side;
      for (let index = row.start; index <= row.end; index++) {
        const w = nodeWidths[index];
        const h = nodeHeights[index];
        const left = row.direction === 1 ? x : x - w;
        const top = y + aboveSpan + topPad + (maxNodeHeight - h) / 2;
        const node = nodes[index];
        node.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
        boxes.set(pathSpec.steps[index].id, { x: left, y: top, w, h, row: rowIndex });
        if (index < row.end) x += row.direction * (w + linkGaps[index]);
      }
      const turnIndex = row.end;
      const turnGap =
        turnIndex < pathSpec.links.length ? Math.max(ch.labelMinGap, labelHeights[turnIndex] + 26) : 0;
      y += row.height + turnGap;
    });
    const height = Math.max(80, y + 6);
    canvas.style.height = `${Math.ceil(height)}px`;
    svg.setAttribute("width", `${canvasWidth}`);
    svg.setAttribute("height", `${Math.ceil(height)}`);
    svg.setAttribute("viewBox", `0 0 ${canvasWidth} ${Math.ceil(height)}`);
    linkLayer.replaceChildren();
    spanLayer.replaceChildren();
    const marker = svg.querySelector("marker")?.id ?? "";

    pathSpec.links.forEach((link, index) => {
      const source = boxes.get(link.source)!;
      const target = boxes.get(link.target)!;
      const sourceRowIndex = source.row;
      const targetRowIndex = target.row;
      const sourceRow = rows[sourceRowIndex];
      const sameRow = sourceRowIndex === targetRowIndex;
      let d: string;
      if (sameRow) {
        const fromX = sourceRow.direction === 1 ? source.x + source.w : source.x;
        const toX = sourceRow.direction === 1 ? target.x : target.x + target.w;
        const lineY = source.y + source.h / 2;
        d = `M${fromX} ${lineY}L${toX} ${lineY}`;
        const label = labels[index];
        if (label) {
          label.style.transform =
            `translate(${Math.round((fromX + toX - labelWidths[index]) / 2)}px,` +
            `${Math.round(Math.min(source.y, target.y) - labelHeights[index] - 6)}px)`;
        }
      } else {
        const right = sourceRow.direction === 1;
        const fromX = right ? source.x + source.w : source.x;
        const toX = right ? target.x + target.w : target.x;
        const fromY = source.y + source.h / 2;
        const toY = target.y + target.h / 2;
        const corridor = right ? canvasWidth - 8 : 8;
        d = `M${fromX} ${fromY}L${corridor} ${fromY}L${corridor} ${toY}L${toX} ${toY}`;
        const label = labels[index];
        if (label) {
          // The row may carry one or more span lanes below its nodes.  A turn
          // label belongs in the remaining turn corridor, not in those lanes.
          // 下一行若把区间放在节点上方，那条带子同样不能被转向标签占掉。
          const targetRow = rows[targetRowIndex];
          const gapTop = sourceRow.y + sourceRow.height;
          const gapBottom = targetRow.aboveSpan ? targetRow.y : target.y;
          const left = right ? corridor - labelWidths[index] - 9 : corridor + 9;
          const top = gapTop + Math.max(4, (gapBottom - gapTop - labelHeights[index]) / 2);
          label.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
        }
      }
      this.svgPath(
        linkLayer,
        d,
        `ch-link ch-link-${link.kind}${link.hot ? " is-hot" : ""}`,
        "chLink",
        link.id,
        marker,
      );
      this.svgPath(linkLayer, d, "ch-link-hit", "chLink", link.id);
    });

    pathSpec.spans.forEach((span, spanIndex) => {
      const side = spanSides[spanIndex];
      type Candidate = { left: number; right: number; y: number };
      let head: Candidate | undefined, widest: Candidate | undefined;
      const firstRow = rowAt(span.startIndex),
        lastRow = rowAt(span.endIndex);
      for (let rowIndex = firstRow; rowIndex <= lastRow; rowIndex++) {
        const row = rows[rowIndex];
        const start = Math.max(span.startIndex, row.start);
        const end = Math.min(span.endIndex, row.end);
        const first = boxes.get(pathSpec.steps[start].id)!;
        const last = boxes.get(pathSpec.steps[end].id)!;
        const near = Math.min(first.x, last.x);
        const far = Math.max(first.x + first.w, last.x + last.w);
        const edge =
          side === 1
            ? row.contentBottom + 8 + spanLevels[spanIndex] * spanLaneHeight
            : row.contentTop - 8 - spanLevels[spanIndex] * spanLaneHeight;
        const barY = edge + side * 6;
        /* 只在区间真正的端点画竖脚；被换行切开的那一头改为延伸到本行的进出边缘。
           两段都画成闭合括号时，跨行区间看起来就是两个各自完整、其中一个还没有标签的
           区间 —— 缺脚的开口正好表示「接着上/下一行」。蛇形排布下链上更早的一端在偶数行
           靠左、奇数行靠右，所以端点要按行方向换算成屏幕坐标，不能直接取 min/max。 */
        const forward = row.direction === 1;
        const headTick = start === span.startIndex;
        const tailTick = end === span.endIndex;
        /* 开口端伸到节点区之外、但要给转向走廊（x = 8 / canvasWidth - 8 的竖线）留出空隙：
           正好停在走廊上会和它连成 T 形，看起来像区间接到了箭头上。 */
        const openNear = 20;
        const openFar = canvasWidth - 20;
        const headX = headTick ? (forward ? near : far) : forward ? openNear : openFar;
        const tailX = tailTick ? (forward ? far : near) : forward ? openFar : openNear;
        const d =
          (headTick ? `M${headX} ${edge}L${headX} ${barY}` : `M${headX} ${barY}`) +
          `L${tailX} ${barY}` +
          (tailTick ? `L${tailX} ${edge}` : "");
        this.svgPath(spanLayer, d, `ch-span-segment${span.hot ? " is-hot" : ""}`, "chSpan", span.id);
        this.svgPath(spanLayer, d, "ch-span-hit", "chSpan", span.id);
        for (const [tick, x] of [
          [headTick, headX],
          [tailTick, tailX],
        ] as const) {
          if (tick) continue;
          this.svgPath(
            spanLayer,
            `M${x - 3} ${barY - 3}l6 6M${x + 2} ${barY - 3}l6 6`,
            "ch-span-continuation",
            "chSpan",
            span.id,
          );
        }
        const candidate = {
          left: Math.min(headX, tailX),
          right: Math.max(headX, tailX),
          y: side === 1 ? barY + 2 : barY - 2 - spanLabelHeights[spanIndex],
        };
        if (headTick) head ??= candidate;
        if (!widest || candidate.right - candidate.left > widest.right - widest.left) widest = candidate;
      }
      const label = spanLabels[spanIndex];
      /* 标签固定跟着区间的起点段：跨行区间只有一个标签，读者按链的流向就能确定它
         属于哪一段，而「最宽的那段」会随视口宽度跳到另一行。 */
      const best = head ?? widest;
      if (label && best) {
        const width = label.offsetWidth;
        const left = Math.max(4, Math.min(canvasWidth - width - 4, (best.left + best.right - width) / 2));
        label.style.transform = `translate(${Math.round(left)}px, ${Math.round(best.y)}px)`;
      }
    });
  }

  layout(): void {
    // A deferred callback can run after a fast scroll has left the block.
    // Measure a real layout, not a content-visibility skipped SSR fallback.
    const visibility = {
      value: this.figure.style.getPropertyValue("content-visibility"),
      priority: this.figure.style.getPropertyPriority("content-visibility"),
    };
    this.figure.style.setProperty("content-visibility", "visible", "important");
    try {
      this.figure.querySelectorAll<HTMLElement>("[data-ch-path]").forEach((pathElement) => {
        const id = pathElement.dataset.chPath;
        const spec = this.spec.paths.find((candidate) => candidate.id === id);
        if (spec) this.layoutPath(spec, pathElement);
      });
      this.refreshHighlighting();
      this.figure.dataset.chReady = "true";
      settleLayout(this.figure);
      this.startResizeObserver();
      const reservation = this.figure.dataset.readingFlowReservation;
      if (reservation) {
        const previous = JSON.parse(reservation);
        if (previous.value) this.figure.style.setProperty("min-height", previous.value, previous.priority);
        else this.figure.style.removeProperty("min-height");
        delete this.figure.dataset.readingFlowReservation;
      }
    } finally {
      if (visibility.value)
        this.figure.style.setProperty("content-visibility", visibility.value, visibility.priority);
      else this.figure.style.removeProperty("content-visibility");
    }
  }

  private startResizeObserver() {
    // Static preparation owns reflow; a detached preview section is not a
    // user resize and must not overwrite its committed graph coordinates.
    if ((window as any).__airiReadingStaticCapture) return;
    if (this.once || this.observer || typeof ResizeObserver === "undefined") return;
    const signature = () =>
      Array.from(
        this.figure.querySelectorAll<HTMLElement>(".ch-viewport,.ch-step,.ch-link-label,.ch-span-label"),
      )
        .map((element) => `${element.clientWidth}x${element.clientHeight}`)
        .join("|");
    this.signature = signature();
    this.observer = new ResizeObserver(() => {
      const next = signature();
      if (next === this.signature) return;
      this.signature = next;
      cancelAnimationFrame(this.frame);
      this.frame = requestAnimationFrame(() => this.layout());
    });
    this.figure
      .querySelectorAll<HTMLElement>(".ch-viewport,.ch-step,.ch-link-label,.ch-span-label")
      .forEach((element) => this.observer?.observe(element));
  }

  private refreshHighlighting() {
    const active = new Set<Element>(),
      related = new Set<HTMLElement>();
    for (const target of Object.values(this.attention)) {
      const path = target?.closest<HTMLElement>("[data-ch-path]");
      if (!target || !path) continue;
      const spec = this.spec.paths.find((item) => item.id === path.dataset.chPath);
      if (!spec) continue;
      const linkId = target.getAttribute("data-ch-link") ?? target.getAttribute("data-ch-link-label"),
        spanId = target.getAttribute("data-ch-span") ?? target.getAttribute("data-ch-span-label"),
        stepId = target.getAttribute("data-ch-step");
      for (const link of spec.links) {
        if (link.id !== linkId && link.source !== stepId && link.target !== stepId) continue;
        for (const element of path.querySelectorAll(`[data-ch-link="${CSS.escape(link.id)}"]`))
          active.add(element);
        const label = this.linkLabel(path, link.id);
        if (label) active.add(label);
        related.add(this.step(path, link.source));
        related.add(this.step(path, link.target));
      }
      const span = spec.spans.find((item) => item.id === spanId);
      if (span) {
        for (const element of path.querySelectorAll(`[data-ch-span="${CSS.escape(span.id)}"]`))
          active.add(element);
        const label = this.spanLabel(path, span.id);
        if (label) active.add(label);
        for (const step of spec.steps.slice(span.startIndex, span.endIndex + 1))
          related.add(this.step(path, step.id));
      }
    }
    for (const element of this.activeMarks) if (!active.has(element)) element.classList.remove("is-active");
    for (const element of active) if (!this.activeMarks.has(element)) element.classList.add("is-active");
    for (const element of this.relatedSteps)
      if (!related.has(element)) element.classList.remove("is-related");
    for (const element of related) if (!this.relatedSteps.has(element)) element.classList.add("is-related");
    this.activeMarks = active;
    this.relatedSteps = related;
  }

  private bindHighlighting() {
    for (const [type, channel, leaving] of [
      ["pointerover", "pointer", false],
      ["pointerout", "pointer", true],
      ["focusin", "focus", false],
      ["focusout", "focus", true],
    ] as const)
      this.figure.addEventListener(
        type,
        (event) => {
          const target = leaving ? event.relatedTarget : event.target;
          const owner =
            target instanceof Element && this.figure.contains(target)
              ? target.closest(
                  "[data-ch-step],[data-ch-link],[data-ch-link-label],[data-ch-span],[data-ch-span-label]",
                )
              : null;
          if (this.attention[channel] === owner) return;
          this.attention[channel] = owner;
          this.refreshHighlighting();
        },
        { signal: this.events.signal },
      );
  }

  destroy() {
    cancelAnimationFrame(this.frame);
    this.observer?.disconnect();
    this.events.abort();
    this.attention.pointer = this.attention.focus = null;
    this.refreshHighlighting();
  }
}

const controllers = new Set<ChainController>();
const controllerByFigure = new WeakMap<HTMLElement, ChainController>();
const deferredObservers = new WeakMap<ParentNode, IntersectionObserver>();
let pagehideBound = false;

export async function initChains(
  root: ParentNode = document,
  options: { once?: boolean; signal?: AbortSignal } = {},
): Promise<void> {
  options.signal?.throwIfAborted();
  const figures = [
    ...(root instanceof HTMLElement && root.matches("[data-chain]") ? [root] : []),
    ...root.querySelectorAll<HTMLElement>("[data-chain]"),
  ];
  if (!figures.length) return;
  await waitForLayoutFonts(root, undefined, options.signal);
  if (options.once) {
    for (const figure of figures) new ChainController(figure, true).layout();
    return;
  }
  const runBatch = async (batch: HTMLElement[]) => {
    let batchStarted = performance.now();
    for (const figure of batch) {
      options.signal?.throwIfAborted();
      if (!figure.isConnected) continue;
      if (controllerByFigure.has(figure)) continue;
      const controller = new ChainController(figure);
      controllerByFigure.set(figure, controller);
      controllers.add(controller);
      controller.layout();
      if (performance.now() - batchStarted >= ch.batchMs) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        batchStarted = performance.now();
      }
    }
  };
  /* 只把视口周边的真实盒测量纳入首屏原子提交；离屏 Chain
     保留 SSR 回退几何，接近视口时再在提前量内完成精确布线。 */
  const { initial, deferred } = partitionVisualLayouts(figures, (figure) => figure);
  await runBatch(initial);
  options.signal?.throwIfAborted();
  const observer = observeDeferredVisualLayouts(deferred, (figure) => figure, runBatch, options.signal);
  if (observer) deferredObservers.set(root, observer);
  if (pagehideBound) return;
  pagehideBound = true;
  window.addEventListener("pagehide", (event) => {
    if (event.persisted) return;
    for (const controller of controllers) controller.destroy();
    controllers.clear();
  });
}

export function disposeChains(root: HTMLElement): void {
  deferredObservers.get(root)?.disconnect();
  deferredObservers.delete(root);
  const figures = [
    ...(root.matches("[data-chain]") ? [root] : []),
    ...root.querySelectorAll<HTMLElement>("[data-chain]"),
  ];
  for (const figure of figures) {
    const controller = controllerByFigure.get(figure);
    if (!controller) continue;
    controller.destroy();
    controllers.delete(controller);
    controllerByFigure.delete(figure);
  }
}
