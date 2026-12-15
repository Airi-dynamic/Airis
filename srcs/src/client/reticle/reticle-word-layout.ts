import { PUBLIC_CONFIG } from "../../shared/public-config";
import type { Bounds, Point, Rect } from "./reticle-geometry";
import { nonVisualText, renderedChildren, suppressesText } from "./reticle-text";

const clearance = 2;
const neighborhood = 122;
const opaque = "pre,img,video,audio,svg,canvas,iframe,button,input,select,textarea,[role=button]";
const ignored = nonVisualText + ',.reader-image-inspection,.reader-corner-beacons[aria-hidden="true"]';

export const wordLabelHeight = 11;
const plotGap = 5;

export type WordPlot = Rect & {
  mode: "full" | "compact" | "subdued";
  narrowLabels: boolean;
  cellsPerRow: number;
  rows: number;
  bandsOpacity: number;
  labelsOpacity: number;
};
export type WordObstacle = Bounds & { solid?: boolean };
type WordRail = {
  corner?: "bottom-left";
  joint: Point;
  end: number;
  railOpacity?: number;
};
export type WordCallout = WordRail & {
  caption: Rect & { opacity?: number };
  captionRail?: WordRail;
  plot?: WordPlot;
};
type PlotWidth = { width: number; columnWidth: number };
type WordSeries = PlotWidth & { peak: number; compact?: PlotWidth };

function overlaps(a: Bounds, b: Bounds) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

export function rectBounds(rect: Rect): Bounds {
  return { left: rect.left, top: rect.top, right: rect.left + rect.width, bottom: rect.top + rect.height };
}

export function wordAnnotationBounds(target: DOMRect, viewport: Bounds): Bounds {
  return {
    left: viewport.left + clearance,
    right: viewport.right - clearance,
    top: Math.max(viewport.top + clearance, target.top - neighborhood),
    bottom: Math.min(viewport.bottom - clearance, target.bottom + neighborhood),
  };
}

/** Block bounds prune distant branches. Text ranges retain the whitespace next to short lines. */
export function readingObstacles(article: Element, area: Bounds, excluded?: Element) {
  const rects: WordObstacle[] = [];
  const range = document.createRange();
  const add = (rect: DOMRect, solid = false) => {
    if (!rect.width || !rect.height || !overlaps(rect, area)) return;
    rects.push({ ...rectBounds(rect), solid });
  };
  const visit = (container: Element) => {
    for (const node of renderedChildren(container)) {
      if (node instanceof Text && node.data.trim()) {
        range.selectNodeContents(node);
        for (const rect of range.getClientRects()) add(rect);
      } else if (node instanceof Element && node !== excluded && !node.matches(ignored)) {
        const rect = node.getBoundingClientRect();
        const visible = overlaps(rect, area);
        if (!visible && (rect.width || rect.height)) continue;
        const style = getComputedStyle(node);
        if (style.visibility !== "visible" || suppressesText(style)) continue;
        if (!visible && style.display !== "contents") continue;
        if (node.matches(opaque)) add(rect, true);
        else visit(node);
      }
    }
  };
  visit(article);
  return rects;
}

function inBounds(rect: Rect, area: Bounds) {
  return (
    rect.left >= area.left &&
    rect.left + rect.width <= area.right &&
    rect.top >= area.top &&
    rect.top + rect.height <= area.bottom
  );
}

function occupiedFraction(rect: Rect, obstacles: Bounds[]) {
  const bounds = rectBounds(rect);
  const clipped = obstacles
    .filter((other) => overlaps(bounds, other))
    .map((other) => ({
      left: Math.max(bounds.left, other.left),
      right: Math.min(bounds.right, other.right),
      top: Math.max(bounds.top, other.top),
      bottom: Math.min(bounds.bottom, other.bottom),
    }));
  if (!clipped.length) return 0;
  // Inline runs and wrapped text can report overlapping rectangles. Count their union once.
  const edges = [...new Set(clipped.flatMap(({ top, bottom }) => [top, bottom]))].sort((a, b) => a - b);
  clipped.sort((a, b) => a.left - b.left);
  let occupied = 0;
  for (let index = 1; index < edges.length; index++) {
    const top = edges[index - 1],
      bottom = edges[index];
    let right = bounds.left;
    for (const part of clipped) {
      if (part.top >= bottom || part.bottom <= top || part.right <= right) continue;
      occupied += (part.right - Math.max(right, part.left)) * (bottom - top);
      right = part.right;
    }
  }
  return occupied / (rect.width * rect.height);
}

/** Keep the plot upright and the labels below the line at either corner. */
export function placeWordCallout(
  area: Bounds,
  obstacles: WordObstacle[],
  frame: Rect,
  series: WordSeries | undefined,
  captionWidth: number,
  captionHeight: number,
  placement: "words" | "image" = "words",
): WordCallout | undefined {
  const { elbowPx, offsetPx, minLengthPx } = PUBLIC_CONFIG.appearance.cv.callout;
  if (area.right <= area.left || area.bottom <= area.top) return;
  const corner = frame.left + frame.width;
  const elbow = (rise: number) => (elbowPx * Math.min(rise, offsetPx + 7)) / offsetPx;
  const at = (rise: number) => ({
    x: corner - elbow(rise),
    y: frame.top - rise,
  });
  const below = (rise: number) => ({
    x: frame.left + elbow(rise),
    y: frame.top + frame.height + rise,
  });
  const captionAt = ({ x, y }: Point) => ({
    left: x - plotGap - captionWidth,
    top: y - captionHeight,
    width: captionWidth,
    height: captionHeight,
  });
  const solids = obstacles.filter((other) => other.solid);
  const text = obstacles.filter((other) => !other.solid);
  const usable = (rect: Rect) =>
    inBounds(rect, area) && !solids.some((other) => overlaps(rectBounds(rect), other));
  const fits = (rect: Rect) => usable(rect) && !text.some((other) => overlaps(rectBounds(rect), other));
  const rises = [
    offsetPx,
    offsetPx + 3,
    offsetPx - 3,
    offsetPx + 6,
    offsetPx - 6,
    offsetPx + 9,
    offsetPx - 9,
    offsetPx + 12,
    offsetPx + 15,
    offsetPx + 18,
  ];
  if (placement === "image") rises.push(offsetPx + 21, offsetPx + 24);
  else rises.push(6, offsetPx + 24);
  const inside = ({ x, y }: Point) => x >= area.left && x <= area.right && y >= area.top && y <= area.bottom;
  const joints = rises.map(at).filter(inside);
  const rails = [
    ...joints.map((joint) => ({ joint, lower: false })),
    ...rises
      .map(below)
      .filter(inside)
      .map((joint) => ({ joint, lower: true })),
  ];
  const positionsAlong = (
    joint: Point,
    lower: boolean,
    width: number,
    top: number,
    bottom: number,
    anchored = false,
  ) => {
    const nearest = lower ? joint.x + plotGap : joint.x - plotGap - width;
    const minLeft = Math.max(area.left, lower ? nearest : nearest - 2 * minLengthPx);
    const maxLeft = Math.min(area.right - width, lower ? nearest + 2 * minLengthPx : nearest);
    const positions = new Set<number>();
    if (minLeft > maxLeft) return { positions, nearest };
    // A lone caption slid along the rail leaves bare leader between it and the
    // elbow. Other rises resolve its collisions instead.
    if (anchored) {
      if (nearest >= minLeft && nearest <= maxLeft) positions.add(nearest);
      return { positions, nearest };
    }
    positions
      .add(Math.min(maxLeft, Math.max(minLeft, nearest)))
      .add(minLeft)
      .add(maxLeft);
    for (const part of obstacles) {
      if (part.bottom <= top || part.top >= bottom) continue;
      for (const left of [part.left - width - 1, part.right + 1])
        if (left >= minLeft && left <= maxLeft) positions.add(left);
    }
    return { positions, nearest };
  };
  const findCaption = (side?: boolean): WordCallout | undefined => {
    let best: WordCallout | undefined;
    let leastCost = Infinity;
    for (const { joint, lower } of rails) {
      if (side !== undefined && side !== lower) continue;
      const { positions, nearest } = positionsAlong(
        joint,
        lower,
        captionWidth,
        joint.y - captionHeight,
        joint.y,
        placement === "words",
      );
      for (const left of positions) {
        const caption = { ...captionAt(joint), left };
        if (!usable(caption)) continue;
        const cover = occupiedFraction(caption, text);
        const rise = lower ? joint.y - (frame.top + frame.height) : frame.top - joint.y;
        const cost =
          40 * cover + (lower ? 3 : 0) + Math.abs(rise - offsetPx) * 0.4 + Math.abs(nearest - left) * 0.04;
        if (cost >= leastCost) continue;
        leastCost = cost;
        best = {
          corner: lower ? "bottom-left" : undefined,
          joint,
          end: lower ? left + captionWidth : left,
          railOpacity: 1 - 0.65 * cover,
          caption: { ...caption, opacity: Math.max(0.36, 1 - 1.2 * cover) },
        };
        if (!cost) return best;
      }
    }
    return best;
  };
  const findPlot = (widths: PlotWidth, narrowLabels: boolean, separate = false) => {
    if (!series) return;
    const { width, columnWidth } = widths;
    const cellsAcross = Math.max(1, Math.floor(columnWidth / 4));
    const fullHeight = Math.min(38, Math.max(23, Math.ceil(series.peak / cellsAcross) * 2.5));
    const sizes = [
      { height: fullHeight, row: 2.5, across: cellsAcross, cost: 0 },
      { height: 18, row: 2, across: Math.max(cellsAcross, Math.floor(columnWidth / 2.8)), cost: 4 },
      { height: 12, row: 1.6, across: Math.max(cellsAcross, Math.floor(columnWidth / 2.2)), cost: 8 },
    ];
    if (placement === "words") {
      sizes.push({
        height: 9,
        row: 1.4,
        across: Math.max(cellsAcross, Math.floor(columnWidth / 1.6)),
        cost: 12,
      });
    }
    // A narrow rail can still hold every category when the short status gets
    // its own extension at the opposite corner.
    const independent = separate ? [findCaption(true), findCaption(false)] : [];
    let best: WordCallout | undefined;
    let bestCost = Infinity;
    for (const size of sizes) {
      const cellsPerRow = Math.ceil(series.peak / Math.floor(size.height / size.row));
      if (cellsPerRow > size.across) continue;
      const rows = Math.ceil(series.peak / cellsPerRow);
      const height = Math.min(size.height, rows * 3.5);
      for (const { joint, lower } of rails) {
        const { y } = joint;
        const status = independent[lower ? 1 : 0];
        if (separate && !status) continue;
        const groupWidth = width + (separate ? 0 : captionWidth + plotGap);
        const { positions, nearest } = positionsAlong(
          joint,
          lower,
          groupWidth,
          y - Math.max(height, separate ? 0 : captionHeight),
          y + wordLabelHeight,
        );
        for (const left of positions) {
          const rise = lower ? y - (frame.top + frame.height) : frame.top - y;
          // Prefer the usual upper rail when both placements have comparable clearance.
          const placementCost =
            size.cost + (lower ? 4 : 0) + Math.abs(rise - offsetPx) * 0.24 + Math.abs(nearest - left) * 0.035;
          if (placementCost >= bestCost) continue;
          // The caption stays at the elbow; only the plot moves along the rail.
          const caption = status?.caption ?? {
            ...captionAt(joint),
            left: lower ? nearest : nearest + width + plotGap,
          };
          const plotLeft = lower && !separate ? left + captionWidth + plotGap : left;
          const bars = { left: plotLeft, top: y - height, width, height };
          const labels = { left: plotLeft, top: y, width, height: wordLabelHeight };
          const end = lower ? left + groupWidth : left;
          const rail = {
            left: Math.min(joint.x, end),
            top: y - 1,
            width: Math.abs(joint.x - end),
            height: 2,
          };
          if (!usable(bars) || !usable(labels) || !usable(caption) || !usable(rail)) continue;
          if (status && [bars, labels, rail].some((part) => overlaps(rectBounds(part), rectBounds(caption))))
            continue;
          // Score bars, labels and caption independently so a small intersection does not hide the whole plot.
          const barCover = occupiedFraction(bars, text);
          const labelCover = occupiedFraction({ ...labels, top: y + 1, height: wordLabelHeight - 2 }, text);
          const captionCover = occupiedFraction(caption, text);
          const railCover = occupiedFraction(rail, text);
          const drawingOverText = placement === "words";
          if (
            barCover > (drawingOverText ? 0.86 : 0.64) ||
            labelCover > (drawingOverText ? 0.55 : 0.5) ||
            captionCover > (status ? 0.76 : 0.5)
          )
            continue;
          const cost = placementCost + 25 * barCover + 35 * labelCover + 30 * captionCover + 8 * railCover;
          if (cost >= bestCost) continue;
          bestCost = cost;
          best = {
            corner: lower ? "bottom-left" : undefined,
            joint,
            end,
            railOpacity: 1 - 0.65 * railCover,
            caption: status?.caption ?? {
              ...caption,
              opacity: 1 - (drawingOverText ? 1.1 : 1.6) * captionCover,
            },
            captionRail: status,
            plot: {
              ...bars,
              height: height + wordLabelHeight,
              mode: barCover || labelCover ? "subdued" : size.cost || narrowLabels ? "compact" : "full",
              narrowLabels,
              cellsPerRow,
              rows,
              bandsOpacity: drawingOverText ? 1 - 0.91 * barCover : 1 - 1.25 * barCover,
              labelsOpacity: 1 - (drawingOverText ? 1.08 : 1.6) * labelCover,
            },
          };
          if (!cost) return { layout: best, cost };
        }
      }
    }
    if (best) return { layout: best, cost: bestCost };
  };
  if (series) {
    const normal = findPlot(series, false);
    const coversText = (result: typeof normal) =>
      placement === "words" && result?.layout.plot?.mode === "subdued";
    if (normal && normal.cost < 5 && !coversText(normal)) return normal.layout;
    const compact = series.compact && findPlot(series.compact, true);
    const combined = compact && (!normal || compact.cost + 5 < normal.cost) ? compact : normal;
    if (combined && combined.cost < 15 && !coversText(combined)) return combined.layout;
    const split = series.compact && findPlot(series.compact, true, true);
    // On stacked DSL steps the preceding line can sit under the first few
    // columns. Use the opposite corner for the caption if it frees the
    // entire plot without putting the caption on another line of text.
    if (split && coversText(combined) && !coversText(split) && split.layout.caption.opacity === 1)
      return split.layout;
    if (split && (!combined || split.cost + 9 < combined.cost)) return split.layout;
    if (combined) return combined.layout;
  }

  if (placement === "image") {
    let best: WordCallout | undefined;
    let leastCover = Infinity;
    for (const { joint, lower } of rails) {
      const width = Math.min(
        captionWidth,
        lower ? area.right - joint.x - plotGap : joint.x - area.left - plotGap,
      );
      if (width < 64) continue;
      const left = lower ? joint.x + plotGap : joint.x - plotGap - width;
      const caption = { ...captionAt(joint), left, width };
      if (!usable(caption)) continue;
      const cover = occupiedFraction(caption, text);
      if (cover >= leastCover) continue;
      best = {
        corner: lower ? "bottom-left" : undefined,
        joint,
        caption: { ...caption, opacity: Math.max(0.34, 1 - cover) },
        end: lower ? left + width : left,
      };
      if (cover === 0) break;
      leastCover = cover;
    }
    return best;
  }

  for (const joint of joints) {
    const caption = captionAt(joint);
    if (fits(caption)) return { joint, caption, end: caption.left };
  }
  const localStatus = findCaption();
  if (localStatus) return localStatus;

  // Drop the plot before displacing the status. Search along the same baseline
  // and allow faint text at the reading edge when the toolbar clips the elbow.
  const edge = at(Math.max(0, frame.top - area.top));
  const shortJoints = joints.length ? joints : [edge];
  const width = Math.min(captionWidth, area.right - area.left);
  const height = Math.min(captionHeight, area.bottom - area.top);
  let best: WordCallout | undefined;
  let leastCover = Infinity;
  for (const joint of shortJoints) {
    const rightmost = Math.min(area.right - width, Math.max(area.left, joint.x - plotGap - width));
    const leftmost = Math.max(area.left, rightmost - 2 * minLengthPx);
    const top = Math.min(area.bottom - height, Math.max(area.top, joint.y - height));
    const positions = [rightmost, leftmost];
    for (const rect of obstacles) {
      if (rect.bottom <= top || rect.top >= top + height) continue;
      positions.push(rect.left - width, rect.right);
    }
    for (const left of positions.sort((a, b) => b - a)) {
      if (left < leftmost || left > rightmost) continue;
      const caption = { left, top, width, height };
      const cover = occupiedFraction(caption, obstacles);
      if (cover >= leastCover) continue;
      best = {
        joint,
        caption: { ...caption, opacity: cover > 0 ? Math.max(0.32, 1 - cover) : 1 },
        end: Math.min(left, joint.x - 1),
      };
      if (cover === 0) return best;
      leastCover = cover;
    }
  }
  return best;
}
