import {
  retainReadingAnchor,
  retainedReadingAnchor,
  restoreReadingAnchor,
  type ReadingAnchor,
} from "../../reading/reading-anchor";
import { figureWirePainter } from "../../../shared/figures/figure-wire-path.mjs";
import { settleLayout } from "../presence";
import { routeFigureEdge } from "../../../shared/figures/figure-geometry.mjs";
/**
 * ownership-links.ts —— Ownership 附属连线。
 *
 * Ownership 的树结构完全由 HTML/CSS 排版；本模块只读取显式 `link` 两端的
 * 锚点，把避开正文的正交连线画在树正文右侧的车道中。路径复用 TOPOLOGY 的障碍与线路避让内核，不做
 * 通用布局重排，不参与 Diagram Worker，也不改变树节点的位置。
 */

import { observeDeferredVisualLayouts, partitionVisualLayouts } from "../../reading/layout/deferred-layout";
import { layoutOwnershipLabels } from "../../../shared/figures/ownership-label-layout.mjs";

type OwnershipEdge = {
  f: string;
  t: string;
  k: "s" | "r" | "d" | "b";
  lab: string;
  ret: string;
  tip: string;
  labHtml?: string;
  retHtml?: string;
  tipHtml?: string;
  hot: boolean;
  sources?: string[];
  files?: string[];
  locs?: string[];
};

type Anchor = { id: string; x: number; y: number; branchY?: number };
type RoutedEdge = {
  edge: OwnershipEdge;
  source: Anchor;
  target: Anchor;
  lane: number;
  label: HTMLElement | null;
  labelY?: number;
  edgeId: string;
};

const SVG_NS = "http://www.w3.org/2000/svg";
const restoringEdgeFocus = new WeakSet<HTMLElement>();
const focusedReadingAnchors = new WeakMap<HTMLElement, ReadingAnchor>();
/* 车道只负责把长纵段彼此错开；标签统一靠近关系的起点，不再把每个标签
   的完整宽度累加进相邻车道，避免少量共享目标把安全区撑到数百像素。 */
const LANE_GAP = 24;
const LABEL_TREE_GAP = 12;
const LABEL_MIN_WIDTH = 156;
const LABEL_MAX_WIDTH = 320;
const LABEL_VIEWPORT_RATIO = 0.3;
let canvasSequence = 0;
const resizeObservers = new WeakMap<HTMLElement, ResizeObserver>();
const pendingLayouts = new Map<HTMLElement, () => void>();
const deferredObservers = new WeakMap<ParentNode, IntersectionObserver>();
const canvasIds = new WeakMap<HTMLElement, string>();
const relayoutByCanvas = new WeakMap<HTMLElement, () => void>();
let toggleListenerBound = false;

/** Persistent native fragments own a local edge namespace. Runtime arrival
 * order must not change otherwise identical markup or its paint address. */
export function canonicalizeOwnershipLinkEdges(root: ParentNode): void {
  const canvases = [
    ...(root instanceof HTMLElement && root.matches(".own-canvas.has-links") ? [root] : []),
    ...root.querySelectorAll<HTMLElement>(".own-canvas.has-links"),
  ];
  for (const [index, canvas] of canvases.entries()) {
    const previous = canvasIds.get(canvas);
    if (!previous) continue;
    const prefix = `minimap-own-link-${index}`;
    for (const node of canvas.querySelectorAll("[data-own-link-edge]")) {
      if (node.closest(".own-canvas.has-links") !== canvas) continue;
      const value = node.getAttribute("data-own-link-edge")!;
      if (!value.startsWith(previous + "-")) continue;
      const edge = value.slice(previous.length + 1);
      if (/^\d+$/u.test(edge)) node.setAttribute("data-own-link-edge", `${prefix}-${edge}`);
    }
    canvasIds.set(canvas, prefix);
  }
}

/** Flush only ResizeObserver work already queued at the initial visual commit. */
export function flushPendingOwnershipLayouts(): void {
  [...pendingLayouts.values()].forEach((run) => run());
}

function hiddenByCollapsedDetails(element: HTMLElement): boolean {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (parent.tagName !== "DETAILS" || (parent as HTMLDetailsElement).open) continue;
    const summary = parent.querySelector(":scope > summary");
    if (!summary?.contains(element)) return true;
  }
  return false;
}

function firstLineCenter(element: HTMLElement, canvasRect: DOMRect): number {
  const textNode = [...element.childNodes].find(
    (node) => node.nodeType === Node.TEXT_NODE && node.textContent?.length,
  );
  if (textNode?.textContent) {
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, Math.min(1, textNode.textContent.length));
    const rect = range.getClientRects()[0];
    if (rect) return rect.top - canvasRect.top + rect.height / 2;
  }
  const rect = element.getBoundingClientRect();
  return rect.top - canvasRect.top + Math.min(10, rect.height / 2);
}

function anchor(canvas: HTMLElement, id: string, canvasRect: DOMRect): Anchor | null {
  const element = canvas.querySelector<HTMLElement>(`[data-own-anchor="${CSS.escape(id)}"]`);
  if (!element || hiddenByCollapsedDetails(element)) return null;
  const row = element.closest<HTMLElement>(".xt-row") ?? element;
  const rect = row.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1) return null;
  const occupiedRight = Math.max(
    element.getBoundingClientRect().right,
    ...[
      ...row.querySelectorAll<HTMLElement>(
        ".own-kind, .own-content > *, .xt-type, .xt-tree-comment > *, .xt-tree-structural > *, .dsl-inline-source",
      ),
    ]
      .filter((part) => getComputedStyle(part).visibility !== "hidden")
      .map((part) => part.getBoundingClientRect().right),
  );
  return {
    id,
    /* Relationship geometry lives in a trailing rail. Connecting from the
       row's right edge keeps the ownership tree at the leading edge of the
       canvas instead of reserving a large invisible gutter on the left. */
    x: occupiedRight - canvasRect.left + 10,
    y: firstLineCenter(element, canvasRect),
  };
}

function appendLinkDetail(element: HTMLElement, canvas: HTMLElement, index: number): void {
  const detail = canvas.querySelector<HTMLElement>(`:scope > [data-own-link-detail="${index}"]`);
  if (!detail) return;
  element.setAttribute("data-dsl-detail-owner", "");
  element.setAttribute("aria-describedby", detail.getAttribute("aria-describedby")!);
  element.append(...detail.childNodes);
  detail.remove();
}

function fillLabel(element: HTMLElement, edge: OwnershipEdge): void {
  const text = document.createElement("i");
  // HTML comes from the build's safe inline renderer, never from author HTML.
  if (edge.labHtml !== undefined && edge.lab) text.innerHTML = edge.labHtml;
  else text.textContent = edge.lab || (!edge.ret ? "来源" : "");
  if (edge.hot) text.prepend(document.createTextNode("★ "));
  const identity = document.createElement("small");
  identity.className = "own-link-address";
  identity.textContent = edge.f + (edge.k === "b" ? " ↔ " : " → ") + edge.t;
  element.append(identity, text);
  if (edge.ret) {
    const result = document.createElement("span");
    result.className = "xt-ret";
    if (edge.retHtml !== undefined) result.innerHTML = edge.retHtml;
    else result.textContent = edge.ret;
    element.append(result);
  }
}

function makeLabel(
  canvas: HTMLElement,
  edge: OwnershipEdge,
  edgeId: string,
  index: number,
): HTMLElement | null {
  if (
    !edge.lab &&
    !edge.ret &&
    !edge.sources?.length &&
    !edge.files?.length &&
    !edge.locs?.length &&
    !edge.tip
  )
    return null;
  const label = document.createElement("span");
  if (canvas.id) label.id = `${canvas.id}-relation-${index}`;
  label.className = `own-link-label dsl-relation-label own-link-label-${edge.k}${edge.hot ? " is-hot" : ""}`;
  /* 连线标签是纯运行时装饰：构建期 HTML 里一个都没有，文字来自 own-link-data 里的
     JSON（脚本不参与搜索投影），因此它从来不在种子语料中。不标记 ignore 的代价很重：
     routeCanvas 每次重排都整批删掉再重建标签、并改写 style.visibility，这两类 mutation
     正好命中 DomCorpus 的种子失效判据（search/dom.ts 里那个 MutationObserver 的 relevant
     过滤），于是读者随便滚几屏就会让整份种子作废 —— 正文分片之后「种子作废」意味着
     「正文不全」，搜索会退化成先把全部分片补齐（实测 一个大型示例文档 上 5.8 秒、DOM 从
     8.9 万涨回 61.5 万）。
     标记 ignore 同时也修正了一处不一致：走种子时标签文字搜不到，走现场投影时却搜得到。 */
  label.dataset.searchIgnore = "";
  label.dataset.ownLinkEdge = edgeId;
  label.tabIndex = 0;
  label.setAttribute("role", "note");
  label.setAttribute("aria-label", `${edge.f} 到 ${edge.t}：${edge.lab || "显式所有权关系"}`);
  label.style.left = "0";
  label.style.top = "0";
  label.style.visibility = "hidden";
  fillLabel(label, edge);
  appendLinkDetail(label, canvas, index);
  canvas.append(label);
  return label;
}

/** 同一锚点上的多条边分配一组窄端口，避免箭头和曲线完全叠在一点。 */
function spreadSharedAnchors(routes: RoutedEdge[]): void {
  const groups = new Map<string, Array<{ anchor: Anchor; oppositeY: number }>>();
  for (const route of routes) {
    const source = groups.get(route.source.id) ?? [];
    source.push({ anchor: route.source, oppositeY: route.target.y });
    groups.set(route.source.id, source);
    const target = groups.get(route.target.id) ?? [];
    target.push({ anchor: route.target, oppositeY: route.source.y });
    groups.set(route.target.id, target);
  }
  for (const slots of groups.values()) {
    if (slots.length < 2) continue;
    slots.sort((left, right) => left.oppositeY - right.oppositeY);
    const step = Math.min(8, 24 / (slots.length - 1));
    slots.forEach(({ anchor }, index) => {
      anchor.branchY = anchor.y + (index - (slots.length - 1) / 2) * step;
    });
  }
}

function revealRelationLabel(target: Element): void {
  const label = target.closest<HTMLElement>(".own-link-label"),
    scroller = label?.closest<HTMLElement>(".xt-scroll");
  if (!label || !scroller) return;
  const box = label.getBoundingClientRect(),
    viewport = scroller.getBoundingClientRect(),
    left = viewport.left + scroller.clientLeft,
    right = left + scroller.clientWidth;
  if (box.left < left) scroller.scrollLeft += box.left - left;
  else if (box.right > right) scroller.scrollLeft += box.right - right;
}

function routeCanvas(canvas: HTMLElement): void {
  const svg = canvas.querySelector<SVGSVGElement>(":scope > .own-link-svg");
  const data = canvas.querySelector<HTMLScriptElement>(":scope > .own-link-data");
  if (!svg || !data) return;
  // Hiding labels and resizing the SVG can blur a focused descendant before
  // the redraw reaches replaceChildren(). Capture its stable identity first.
  const focusBefore = document.activeElement;
  const focusedEdge =
    focusBefore && svg.contains(focusBefore)
      ? focusBefore.closest<SVGElement>(".own-link-edge")?.dataset.ownLinkEdge
      : undefined;
  const focusedLabel =
    focusBefore instanceof HTMLElement &&
    canvas.contains(focusBefore) &&
    focusBefore.closest(".own-link-label")
      ? focusBefore
      : null;
  const scroller = canvas.closest<HTMLElement>(".xt-scroll");
  const previousScrollLeft = scroller?.scrollLeft ?? 0;
  const viewportWidth = scroller?.clientWidth || canvas.parentElement?.clientWidth || canvas.clientWidth;
  // The relation rail expands the canvas, not the tree's text layout. Keep the
  // tree at its reading width so adding the rail cannot move chips into it.
  const forest = canvas.querySelector<HTMLElement>(":scope > .own-forest-row");
  if (forest) forest.style.width = `${viewportWidth}px`;
  const labelWidth = Math.round(
    Math.min(LABEL_MAX_WIDTH, Math.max(LABEL_MIN_WIDTH, viewportWidth * LABEL_VIEWPORT_RATIO)),
  );
  /* 关系说明先按当前可视宽度取得可读上限，再参与车道与纵向避让。
     这样长句会形成两三行紧凑卡片，而不是一条 480px 的单行横幅。 */
  canvas.style.setProperty("--own-link-label-max", `${labelWidth}px`);
  let edges: OwnershipEdge[];
  try {
    edges = JSON.parse(data.textContent ?? "[]");
  } catch {
    return;
  }

  const existingLabels = [...canvas.querySelectorAll<HTMLElement>(":scope > .own-link-label")];
  canvas
    .querySelectorAll(".own-link-endpoint-active")
    .forEach((endpoint) => endpoint.classList.remove("own-link-endpoint-active"));
  canvas.style.paddingLeft = "0px";
  canvas.style.width = "";
  canvas.style.minHeight = "";
  existingLabels.forEach((label) => {
    label.style.width = "";
    label.style.visibility = "hidden";
  });
  const edgePrefix = canvasIds.get(canvas) ?? `own-link-${++canvasSequence}`;
  canvasIds.set(canvas, edgePrefix);
  const labels = edges.map(
    (edge, index) =>
      existingLabels.find((label) => label.dataset.ownLinkEdge === `${edgePrefix}-${index}`) ??
      makeLabel(canvas, edge, `${edgePrefix}-${index}`, index),
  );

  let canvasRect = canvas.getBoundingClientRect();
  const visible: RoutedEdge[] = edges.flatMap((edge, index) => {
    const source = anchor(canvas, edge.f, canvasRect);
    const target = anchor(canvas, edge.t, canvasRect);
    return source && target
      ? [{ edge, source, target, lane: 0, label: labels[index], edgeId: `${edgePrefix}-${index}` }]
      : [];
  });

  const laneEnds: number[] = [];
  [...visible]
    .sort((left, right) => Math.min(left.source.y, left.target.y) - Math.min(right.source.y, right.target.y))
    .forEach((route) => {
      const labelHalf = (route.label?.offsetHeight ?? 0) / 2;
      const top = Math.min(route.source.y, route.target.y) - labelHalf - 8;
      const bottom = Math.max(route.source.y, route.target.y) + labelHalf + 8;
      let lane = 0;
      while (lane < laneEnds.length && laneEnds[lane] + 12 > top) lane++;
      route.lane = lane;
      laneEnds[lane] = bottom;
    });

  const rows = [...canvas.querySelectorAll<HTMLElement>(".xt-row")].filter(
    (row) => !hiddenByCollapsedDetails(row),
  );
  const sourcesVisible = canvas.closest(".is-tree-source-visible") !== null;
  // Use occupied text/badge boxes, not the viewport-wide row background.
  // The optional absolute source track is a real obstacle when visible.
  const occupied = rows.flatMap((row) =>
    [
      ...row.querySelectorAll<HTMLElement>(
        ".own-kind, .own-content, .xt-type, .xt-tree-comment, .xt-tree-structural, .dsl-inline-source",
      ),
    ].filter(
      (element) =>
        (sourcesVisible || !element.closest(".xt-tree-sources")) &&
        getComputedStyle(element).display !== "none" &&
        getComputedStyle(element).visibility !== "hidden",
    ),
  );

  const outerLane = Math.max(0, ...visible.map((route) => route.lane));
  const laneOffsets = Array.from({ length: outerLane + 1 }, (_, lane) => lane * LANE_GAP);
  const widestLabel = Math.max(0, ...visible.map((route) => route.label?.offsetWidth ?? 0));
  const readingOrder = [...visible].sort(
    (left, right) =>
      left.source.y + left.target.y - (right.source.y + right.target.y) || left.source.y - right.source.y,
  );
  const labeled = readingOrder.filter((route) => route.label);
  // Shared width keeps both chip edges aligned and makes height measurement
  // final. Density never creates a second column or reverses source order.
  labeled.forEach((route) => {
    route.label!.style.width = `${widestLabel}px`;
  });
  const rail = layoutOwnershipLabels(
    labeled.map((route) => ({
      height: route.label!.offsetHeight,
      preferredY: (route.source.y + route.target.y) / 2,
    })),
    canvasRect.height,
  );
  labeled.forEach((route, index) => {
    route.labelY = rail.centers[index];
  });
  canvas.style.minHeight = `${rail.height}px`;
  // Keep keyboard reading order identical to visual order, retaining node
  // identity and focus when no reorder is needed.
  const currentOrder = existingLabels.filter((label) => labeled.some((route) => route.label === label));
  if (labeled.some((route, index) => route.label !== currentOrder[index])) {
    labeled.forEach((route) => canvas.append(route.label!));
  }
  // Obstacles are spatial, not a single width for every row in the forest.
  // A long explanation below all relation endpoints must not push unrelated
  // upper relation cards outside the reader. Include the chosen label band too.
  const bands = visible.map((route) => ({
    top:
      Math.min(
        route.source.y,
        route.target.y,
        (route.labelY ?? route.source.y) - (route.label?.offsetHeight ?? 0) / 2,
      ) - 8,
    bottom:
      Math.max(
        route.source.y,
        route.target.y,
        (route.labelY ?? route.source.y) + (route.label?.offsetHeight ?? 0) / 2,
      ) + 8,
  }));
  const contentRight = Math.max(
    0,
    ...occupied.flatMap((element) => {
      // A content span can contain only a text node. Measuring its children
      // misses those words; measure the occupied line fragments instead.
      const range = document.createRange();
      range.selectNodeContents(element);
      return [...range.getClientRects()].flatMap((rect) => {
        const top = rect.top - canvasRect.top;
        const bottom = rect.bottom - canvasRect.top;
        return !visible.length || bands.some((band) => top < band.bottom && bottom > band.top)
          ? [rect.right - canvasRect.left]
          : [];
      });
    }),
  );
  const labelBandWidth = widestLabel;
  /* 主树先独立完成布局。关系车道与标签随后只向右扩展画布，既不挤压节点
     也不制造左侧空洞；超出阅读器宽度的部分交给 xt-scroll。 */
  const laneBase = contentRight + 48;
  const labelStart = laneBase + laneOffsets[outerLane] + LABEL_TREE_GAP + 18;
  const requiredWidth = visible.length ? Math.ceil(labelStart + labelBandWidth + 18) : contentRight;
  canvas.style.width = `${Math.max(viewportWidth, requiredWidth)}px`;

  canvasRect = canvas.getBoundingClientRect();
  const shifted = readingOrder.flatMap((route) => {
    const source = anchor(canvas, route.edge.f, canvasRect);
    const target = anchor(canvas, route.edge.t, canvasRect);
    return source && target ? [{ ...route, source, target }] : [];
  });
  spreadSharedAnchors(shifted);
  const labelCenter = labelStart + widestLabel / 2;

  const markerNormal = `${edgePrefix}-marker-normal`;
  const markerRpc = `${edgePrefix}-marker-rpc`;
  svg.setAttribute("width", String(canvasRect.width));
  svg.setAttribute("height", String(canvasRect.height));
  svg.setAttribute("viewBox", `0 0 ${canvasRect.width} ${canvasRect.height}`);
  svg.replaceChildren();
  const defs = document.createElementNS(SVG_NS, "defs");
  for (const [id, kind] of [
    [markerNormal, "s"],
    [markerRpc, "r"],
  ] as const) {
    const marker = document.createElementNS(SVG_NS, "marker");
    marker.setAttribute("id", id);
    marker.setAttribute("viewBox", "0 0 10 10");
    marker.setAttribute("refX", "8.5");
    marker.setAttribute("refY", "5");
    marker.setAttribute("markerUnits", "userSpaceOnUse");
    marker.setAttribute("markerWidth", "8");
    marker.setAttribute("markerHeight", "8");
    marker.setAttribute("orient", "auto-start-reverse");
    const template = canvas.querySelector<SVGSVGElement>(".own-marker-template");
    for (const shape of template?.children ?? []) {
      const arrow = shape.cloneNode(true) as SVGElement;
      arrow.setAttribute("class", `own-link-marker own-link-marker-${kind}`);
      marker.append(arrow);
    }
    defs.append(marker);
  }
  svg.append(defs);

  const occupiedPaths: { x: number; y: number }[][] = [];
  const obstacleBoxes = occupied.flatMap((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    return [...range.getClientRects()].map((rect) => ({
      x: rect.left - canvasRect.left,
      y: rect.top - canvasRect.top,
      width: rect.width,
      height: rect.height,
    }));
  });
  const plans = shifted.map((route) => {
    const self = route.source.id === route.target.id;
    const portSourceY = route.source.y - (self ? 7 : 0);
    const portTargetY = route.target.y + (self ? 7 : 0);
    const sourceY = (route.source.branchY ?? route.source.y) - (self ? 7 : 0);
    const targetY = (route.target.branchY ?? route.target.y) + (self ? 7 : 0);
    const laneX = laneBase + laneOffsets[route.lane];
    const inBand = obstacleBoxes.filter(
      (box) =>
        box.y < Math.max(sourceY, targetY) + 24 && box.y + box.height > Math.min(sourceY, targetY) - 24,
    );
    const prior = occupiedPaths
      .filter((path) =>
        path.some(
          (point) => point.y >= Math.min(sourceY, targetY) - 24 && point.y <= Math.max(sourceY, targetY) + 24,
        ),
      )
      .slice(-64);
    const points = routeFigureEdge(
      { x: route.source.x + 20, y: sourceY, width: 0, height: 0 },
      { x: route.target.x + 20, y: targetY, width: 0, height: 0 },
      inBand,
      canvasRect.width,
      canvasRect.height,
      [
        { x: laneX, y: sourceY },
        { x: laneX, y: targetY },
      ],
      { paths: prior, offset: 0, clearance: 4, separateWires: false },
    );
    const terminalPoints = [
      { x: route.source.x, y: portSourceY },
      { x: route.source.x + 12, y: portSourceY },
      { x: route.source.x + 12, y: sourceY },
      ...points,
      { x: route.target.x + 12, y: targetY },
      { x: route.target.x + 12, y: portTargetY },
      { x: route.target.x, y: portTargetY },
    ];
    occupiedPaths.push(terminalPoints);
    return { route, sourceY, targetY, portSourceY, portTargetY, laneX, points: terminalPoints };
  });
  const wirePath = figureWirePainter(plans.map((plan) => plan.points));
  const crossovers: SVGGElement[] = [];
  plans.forEach(({ route, sourceY, targetY, portSourceY, portTargetY, laneX, points }) => {
    const pathData = wirePath(points);
    const bridge = document.createElementNS(SVG_NS, "path");
    bridge.setAttribute("d", wirePath(points, true));
    bridge.setAttribute("class", "own-link-bridge");
    const edgeId = route.edgeId;
    const group = document.createElementNS(SVG_NS, "g");
    group.dataset.ownLinkEdge = edgeId;
    group.dataset.ownLinkSource = route.source.id;
    group.dataset.ownLinkTarget = route.target.id;
    group.setAttribute("class", "own-link-edge");
    const crossover = document.createElementNS(SVG_NS, "g");
    crossover.dataset.ownLinkEdge = edgeId;
    crossover.setAttribute("class", "own-link-edge own-link-crossovers");
    const background = document.createElementNS(SVG_NS, "path");
    background.setAttribute("d", pathData);
    background.setAttribute("class", "own-link-backdrop");
    const hit = document.createElementNS(SVG_NS, "path");
    hit.setAttribute("d", pathData);
    hit.setAttribute("class", "own-link-hit");
    hit.setAttribute("tabindex", "0");
    hit.setAttribute("role", "img");
    hit.setAttribute(
      "aria-label",
      `${route.source.id} 到 ${route.target.id}：${route.edge.lab || "显式所有权关系"}`,
    );
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", pathData);
    path.setAttribute(
      "class",
      `own-link-path own-link-path-${route.edge.k}${route.edge.hot ? " is-hot" : ""}`,
    );
    const marker = route.edge.k === "r" ? markerRpc : markerNormal;
    path.setAttribute("marker-end", `url(#${marker})`);
    if (route.edge.k === "b") path.setAttribute("marker-start", `url(#${marker})`);
    if (route.label) {
      const y = Math.max(
        Math.min(sourceY, targetY),
        Math.min(Math.max(sourceY, targetY), route.labelY ?? sourceY),
      );
      const leaderPoints = [
        { x: laneX, y },
        { x: labelStart - 8, y },
        { x: labelStart - 8, y: route.labelY ?? y },
        { x: labelStart, y: route.labelY ?? y },
      ];
      const leader = document.createElementNS(SVG_NS, "path"),
        leaderBridge = document.createElementNS(SVG_NS, "path");
      leader.setAttribute("d", wirePath(leaderPoints));
      leader.setAttribute("class", "own-link-label-leader");
      leaderBridge.setAttribute("d", wirePath(leaderPoints, true));
      leaderBridge.setAttribute("class", "own-link-bridge");
      const leaderCap = leader.cloneNode(false) as SVGPathElement;
      leaderCap.setAttribute("d", wirePath(leaderPoints, true));
      crossover.append(leaderBridge, leaderCap);
      group.append(leader);
    }
    const endpoints = [
      { ...route.source, y: portSourceY },
      { ...route.target, y: portTargetY },
    ].map((anchor) => {
      const point = document.createElementNS(SVG_NS, "rect");
      point.setAttribute("x", String(anchor.x - 1));
      point.setAttribute("y", String(anchor.y - 3));
      point.setAttribute("width", "2");
      point.setAttribute("height", "6");
      point.setAttribute("class", "own-link-port");
      return point;
    });
    const bridgeStroke = path.cloneNode(false) as SVGPathElement;
    bridgeStroke.setAttribute("d", wirePath(points, true));
    bridgeStroke.removeAttribute("marker-end");
    bridgeStroke.removeAttribute("marker-start");
    crossover.append(bridge, bridgeStroke);
    crossovers.push(crossover);
    group.append(background, path, ...endpoints, hit);
    svg.append(group);
    if (route.label) {
      route.label.dataset.ownLinkEdge = edgeId;
      route.label.style.left = `${labelCenter}px`;
      route.label.style.top = `${route.labelY ?? (sourceY + targetY) / 2}px`;
      route.label.style.visibility = "visible";
    }
  });
  // Bridge caps paint after every trunk, independently of authored edge order.
  svg.append(...crossovers);
  if (scroller && !canvas.dataset.ownLinkInitialScroll) {
    canvas.dataset.ownLinkInitialScroll = "tree";
    /* 初始视图锚定主树；关系说明位于其后的低优先级横向轨道，读者需要时
       横向滚动即可，不再为了先露标签而把正文推出右边界。 */
    scroller.scrollLeft = 0;
  } else if (scroller) {
    // Measuring the unexpanded tree can temporarily clamp the scroll offset.
    // Restore the reader position after committing the complete relation rail.
    scroller.scrollLeft = previousScrollLeft;
  }
  canvas.dataset.ownLinksReady = "true";
  settleLayout(canvas);
  if (focusedLabel?.isConnected) {
    restoringEdgeFocus.add(canvas);
    try {
      focusedLabel.focus({ preventScroll: true });
    } finally {
      restoringEdgeFocus.delete(canvas);
    }
    revealRelationLabel(focusedLabel);
    const anchor = focusedReadingAnchors.get(canvas);
    if (anchor && retainedReadingAnchor() === anchor) restoreReadingAnchor(anchor);
  }
  if (focusedEdge)
    canvas
      .querySelector<SVGElement>(
        `.own-link-edge[data-own-link-edge="${CSS.escape(focusedEdge)}"] .own-link-hit`,
      )
      ?.focus({ preventScroll: true });
}

function activeEdgeId(target: EventTarget | null): string | undefined {
  return target instanceof Element
    ? target.closest<SVGElement | HTMLElement>("[data-own-link-edge]")?.dataset.ownLinkEdge
    : undefined;
}

function setActive(canvas: HTMLElement, edgeId: string, active: boolean): void {
  const selector = `[data-own-link-edge="${CSS.escape(edgeId)}"]`;
  // Crossover paint layers share the edge id; the source/target record stays
  // on its main group even when that group moves above the other wires.
  const group = canvas.querySelector<SVGGElement>(
    `.own-link-edge${selector}[data-own-link-source][data-own-link-target]`,
  );
  if (!group) return;
  for (const layer of canvas.querySelectorAll<SVGGElement>(`.own-link-edge${selector}`)) {
    layer.classList.toggle("is-edge-active", active);
    layer.querySelector(".own-link-path")?.classList.toggle("is-edge-active", active);
  }
  group.querySelector(".own-link-backdrop")?.classList.toggle("is-edge-active", active);
  canvas.querySelector<HTMLElement>(`.own-link-label${selector}`)?.classList.toggle("is-edge-active", active);
  for (const endpoint of [group.dataset.ownLinkSource, group.dataset.ownLinkTarget]) {
    if (!endpoint) continue;
    const anchor = canvas.querySelector<HTMLElement>(`[data-own-anchor="${CSS.escape(endpoint)}"]`);
    anchor?.classList.toggle("own-link-endpoint-active", active);
  }
  // 激活组放到 SVG 末尾，衬底才会真正盖住此前绘制的其它关系线。
  const parent = group.parentElement;
  if (active && parent && parent.lastElementChild !== group && !restoringEdgeFocus.has(canvas)) {
    const focused = group.contains(document.activeElement) ? (document.activeElement as SVGElement) : null;
    const focusedGroup = document.activeElement?.closest<SVGElement>(".own-link-edge");
    if (focusedGroup && focusedGroup !== group && focusedGroup.parentElement === parent) {
      // Keep keyboard focus foremost. Moving another active group immediately
      // below it must not detach the focused path or start focusout redraw loops.
      if (group.nextElementSibling !== focusedGroup) parent.insertBefore(group, focusedGroup);
    } else parent.append(group);
    if (focused && document.activeElement !== focused) {
      restoringEdgeFocus.add(canvas);
      try {
        focused.focus({ preventScroll: true });
      } finally {
        restoringEdgeFocus.delete(canvas);
      }
    }
  }
}

function clearActive(canvas: HTMLElement): void {
  const ids = new Set(
    [...canvas.querySelectorAll<HTMLElement>(".own-link-edge.is-edge-active")]
      .map((edge) => edge.dataset.ownLinkEdge)
      .filter((id): id is string => Boolean(id)),
  );
  for (const id of ids) setActive(canvas, id, false);
}

const cleanupByCanvas = new WeakMap<HTMLElement, () => void>();
export function initOwnershipLinks(root: ParentNode = document, options: { once?: boolean } = {}): void {
  const canvases = [
    ...(root instanceof HTMLElement && root.matches(".own-canvas.has-links") ? [root] : []),
    ...root.querySelectorAll<HTMLElement>(".own-canvas.has-links"),
  ];
  if (!canvases.length) return;
  if (options.once) {
    for (const canvas of canvases) routeCanvas(canvas);
    return;
  }
  const bindCanvas = (canvas: HTMLElement): void => {
    if (canvas.dataset.ownershipLinksBound === "true") return;
    const block = canvas.closest<HTMLElement>(".custom-block.ownership");
    /* 离屏块的文字列宽与连线由两个观察器独立唤醒。连线必须等列宽
       提交后再读取锚点，否则会先按 SSR 回退宽度路由、紧接着又重画一次。 */
    if (block && block.dataset.dslLayoutReady !== "true") {
      canvas.dataset.visualLayoutDeferred = "true";
      block.addEventListener(
        "airi:dsl-layout-ready",
        () => {
          delete canvas.dataset.visualLayoutDeferred;
          bindCanvas(canvas);
        },
        { once: true },
      );
      return;
    }
    canvas.dataset.ownershipLinksBound = "true";
    const lifetime = new AbortController();
    let disposed = false;
    let redrawFrame = 0;
    cleanupByCanvas.set(canvas, () => {
      disposed = true;
      cancelAnimationFrame(redrawFrame);
      lifetime.abort();
      delete canvas.dataset.ownershipLinksBound;
    });
    const redraw = () => {
      canvas.dataset.ownLinksReady = "false";
      cancelAnimationFrame(redrawFrame);
      const run = () => {
        cancelAnimationFrame(redrawFrame);
        if (disposed || !canvas.isConnected) {
          pendingLayouts.delete(canvas);
          return;
        }
        pendingLayouts.delete(canvas);
        routeCanvas(canvas);
        refresh();
      };
      pendingLayouts.set(canvas, run);
      redrawFrame = requestAnimationFrame(run);
    };
    let pointerEdge: string | undefined;
    let focusEdge: string | undefined;
    const refresh = () => {
      clearActive(canvas);
      for (const id of new Set([pointerEdge, focusEdge].filter((value): value is string => Boolean(value)))) {
        setActive(canvas, id, true);
      }
    };
    const setPointer = (next: string | undefined) => {
      if (next === pointerEdge) return;
      pointerEdge = next;
      refresh();
    };
    routeCanvas(canvas);
    block?.addEventListener("airi:dsl-layout-ready", () => redraw(), { signal: lifetime.signal });
    relayoutByCanvas.set(canvas, () => {
      pointerEdge = undefined;
      focusEdge = undefined;
      redraw();
    });
    /* 关系卡宽度按可视区计算，树行高度也可能随容器宽度变化。仅在首屏
       路由一次会让窄屏坐标残留到桌面宽度，标签因此落进块尾说明。监听
       实际滚动容器而非 window，侧栏拖拽和浏览器审计改 viewport 都能覆盖。 */
    const scroller = canvas.closest<HTMLElement>(".xt-scroll");
    if (scroller && "ResizeObserver" in window && !(window as any).__airiReadingStaticCapture) {
      resizeObservers.get(canvas)?.disconnect();
      let observedSize = `${scroller.clientWidth}x${scroller.clientHeight}`;
      const observer = new ResizeObserver(() => {
        const next = `${scroller.clientWidth}x${scroller.clientHeight}`;
        /* 注册后的初始通知不代表尺寸变化，避免首轮 routeCanvas 之后又在
           正文开放边界附近排入一次无意义重绘。 */
        if (next === observedSize) return;
        observedSize = next;
        canvas.dataset.ownLinksReady = "false";
        redraw();
      });
      observer.observe(scroller);
      resizeObservers.set(canvas, observer);
    }
    canvas.addEventListener(
      "pointerover",
      (event) => {
        setPointer(activeEdgeId(event.target));
      },
      { signal: lifetime.signal },
    );
    canvas.addEventListener(
      "pointermove",
      (event) => {
        setPointer(activeEdgeId(document.elementFromPoint(event.clientX, event.clientY)));
      },
      { signal: lifetime.signal },
    );
    canvas.addEventListener("pointerleave", () => setPointer(undefined), { signal: lifetime.signal });
    canvas.addEventListener(
      "focusin",
      (event) => {
        if (event.target instanceof Element) {
          revealRelationLabel(event.target);
          const label = event.target.closest<HTMLElement>(".own-link-label");
          if (label && !restoringEdgeFocus.has(canvas)) {
            // The selected relationship is the reading point while its tree
            // and the auxiliary rail settle at a new width.
            const anchor: ReadingAnchor = {
              screenY: label.getBoundingClientRect().top,
              resolveY: () => (label.isConnected ? label.getBoundingClientRect().top : null),
            };
            focusedReadingAnchors.set(canvas, anchor);
            retainReadingAnchor(anchor, lifetime.signal);
          }
        }
        focusEdge = activeEdgeId(event.target);
        refresh();
      },
      { signal: lifetime.signal },
    );
    canvas.addEventListener(
      "focusout",
      () => {
        queueMicrotask(() => {
          if (disposed) return;
          focusEdge = activeEdgeId(document.activeElement);
          refresh();
        });
      },
      { signal: lifetime.signal },
    );
  };
  const entries = canvases.map((canvas) => ({
    canvas,
    block: canvas.closest<HTMLElement>(".custom-block.ownership") ?? canvas,
  }));
  /* 可见性判断必须读 content-visibility 边界本身，不能读其内部 canvas 的
     rect；后者会强制浏览器提前展开每个原本被跳过的离屏所有权树。 */
  const { initial, deferred } = partitionVisualLayouts(entries, ({ block }) => block);
  deferred.forEach(({ canvas }) => {
    canvas.dataset.visualLayoutDeferred = "true";
  });
  initial.forEach(({ canvas }) => bindCanvas(canvas));
  const observer = observeDeferredVisualLayouts(
    deferred,
    ({ block }) => block,
    (batch) =>
      batch.forEach(({ canvas }) => {
        delete canvas.dataset.visualLayoutDeferred;
        bindCanvas(canvas);
      }),
  );
  if (observer) deferredObservers.set(root, observer);
  if (toggleListenerBound) return;
  toggleListenerBound = true;
  document.addEventListener(
    "toggle",
    (event) => {
      const canvas = (event.target as Element).closest?.(".own-canvas") as HTMLElement | null;
      if (canvas) relayoutByCanvas.get(canvas)?.();
    },
    { capture: true },
  );
}

/** A shard owns the DOM nodes and their observers. Disconnect before clearing
 * the shard so detached canvases cannot remain retained by queued callbacks. */
export function disposeOwnershipLinks(root: HTMLElement): void {
  deferredObservers.get(root)?.disconnect();
  deferredObservers.delete(root);
  for (const canvas of root.querySelectorAll<HTMLElement>(".own-canvas.has-links")) {
    cleanupByCanvas.get(canvas)?.();
    cleanupByCanvas.delete(canvas);
    resizeObservers.get(canvas)?.disconnect();
    resizeObservers.delete(canvas);
    pendingLayouts.delete(canvas);
    relayoutByCanvas.delete(canvas);
  }
}
