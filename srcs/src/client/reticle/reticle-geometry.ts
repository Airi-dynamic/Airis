import { PUBLIC_CONFIG } from "../../shared/public-config";
const cfg = PUBLIC_CONFIG.appearance.cv;
export type Rect = { left: number; top: number; width: number; height: number };
export type Bounds = { left: number; top: number; right: number; bottom: number };
export type Point = { x: number; y: number };
const n = (value: number) => value.toFixed(1);
export const corners = (r: Rect): Point[] => [
  { x: r.left, y: r.top },
  { x: r.left + r.width, y: r.top },
  { x: r.left, y: r.top + r.height },
  { x: r.left + r.width, y: r.top + r.height },
];
/** One path: four directed segments, each ending in an open arrow at the ROI. */
export function cornerArrowPath(
  target: Point[],
  bounds: Bounds,
  part: "all" | "shafts" | "heads" = "all",
  clearance = 0,
): string {
  const origins = corners({
    left: bounds.left,
    top: bounds.top,
    width: bounds.right - bounds.left,
    height: bounds.bottom - bounds.top,
  });
  return target
    .map((end, i) => {
      const start = origins[i],
        dx = end.x - start.x,
        dy = end.y - start.y,
        distance = Math.hypot(dx, dy);
      if (distance < 2 * clearance + 1) return "";
      const size = Math.min(cfg.arrowPx, (distance - 2 * clearance) / 2),
        ux = dx / distance,
        uy = dy / distance;
      const tx = end.x - ux * clearance,
        ty = end.y - uy * clearance;
      const bx = tx - ux * size,
        by = ty - uy * size;
      const shaft = `M ${n(start.x + ux * clearance)} ${n(start.y + uy * clearance)} L ${n(tx)} ${n(ty)}`;
      const head = `M ${n(bx - uy * size * 0.45)} ${n(by + ux * size * 0.45)} L ${n(tx)} ${n(ty)} L ${n(bx + uy * size * 0.45)} ${n(by - ux * size * 0.45)}`;
      return part === "shafts" ? shaft : part === "heads" ? head : shaft + " " + head;
    })
    .join(" ");
}
export function searchFrame(target: Rect, bounds: Bounds): Rect {
  const c = cfg.search,
    availableW = Math.max(0, bounds.right - bounds.left - 2 * c.inset),
    availableH = Math.max(0, bounds.bottom - bounds.top - 2 * c.inset);
  const width = Math.min(availableW, Math.max(c.minWidth, target.width + 2 * c.padX));
  const height = Math.min(availableH, Math.max(c.minHeight, target.height + 2 * c.padY));
  return {
    width,
    height,
    left: Math.max(
      bounds.left + c.inset,
      Math.min(bounds.right - c.inset - width, target.left + (target.width - width) / 2),
    ),
    top: Math.max(
      bounds.top + c.inset,
      Math.min(bounds.bottom - c.inset - height, target.top + (target.height - height) / 2),
    ),
  };
}
/** 准信标记的是命中词本身，而框为留在边界内会被整体夹回，两者因此会错开。
 *  准信相对框心的位移，就是夹回量。 */
export function sightOffset(frame: Rect, target: Rect): Point {
  return {
    x: target.left + target.width / 2 - (frame.left + frame.width / 2),
    y: target.top + target.height / 2 - (frame.top + frame.height / 2),
  };
}
function tickStep(length: number): number {
  const minimum = Math.max(cfg.ruler.minorPx, length / (cfg.ruler.maxTicks + 1));
  const power = 10 ** Math.floor(Math.log10(minimum));
  return [1, 2, 5, 10].map((x) => x * power).find((x) => x >= minimum) ?? power * 10;
}
export function rulerPath(width: number, height: number): string {
  const commands: string[] = [];
  for (const [length, horizontal] of [
    [width, true],
    [height, false],
  ] as const) {
    const step = tickStep(length);
    for (let i = 1; i * step < length && i <= cfg.ruler.maxTicks; i++) {
      const p = i * step,
        long = p % Math.max(cfg.ruler.majorPx, step * 5) < 0.01,
        size = long ? 5 : 2.5;
      commands.push(
        horizontal
          ? `M ${n(p)} 0 v ${size} M ${n(p)} ${n(height)} v -${size}`
          : `M 0 ${n(p)} h ${size} M ${n(width)} ${n(p)} h -${size}`,
      );
    }
  }
  return commands.join(" ");
}
/** Route the whole caption, including its underline, inside the target's viewport.
 * Side gutters keep the original outward leaders. Wide targets use inward diagonals
 * in the upper/lower band; the two captions occupy opposite halves of that band. */
function calloutLeader(x: number, y: number, joint: number, line: number, end: number, clearance: number) {
  const distance = Math.hypot(joint - x, line - y);
  if (distance > clearance) {
    const ratio = clearance / distance;
    return `M ${n(x + (joint - x) * ratio)} ${n(y + (line - y) * ratio)} L ${n(joint)} ${n(line)} L ${n(end)} ${n(line)}`;
  }
  const remaining = Math.sqrt(Math.max(0, clearance ** 2 - (line - y) ** 2));
  const direction = Math.sign(end - joint);
  const start = x + direction * remaining;
  return (end - start) * direction > 0 ? `M ${n(start)} ${n(line)} L ${n(end)} ${n(line)}` : "";
}

export function calloutGeometry(
  frame: Rect,
  bounds: Bounds,
  widths: number[],
  labelHeight: number,
  clearance = 0,
) {
  const inset = cfg.callout.safeInsetPx;
  const left = bounds.left - frame.left,
    right = bounds.right - frame.left;
  const top = bounds.top - frame.top,
    bottom = bounds.bottom - frame.top;
  const above = -top,
    below = bottom - frame.height;
  const bandMinimum = labelHeight + 4;
  return [0, 1].map((index) => {
    const first = index === 0;
    const preferred = first ? -1 : 1;
    const gutters = [
      { direction: preferred, room: preferred < 0 ? -left : right - frame.width },
      { direction: -preferred, room: preferred < 0 ? right - frame.width : -left },
    ];
    const requested = Math.max(cfg.callout.minLengthPx, widths[index]);
    const complete = gutters.find((g) => g.room >= requested + cfg.callout.elbowPx + inset);
    const usable = gutters.find((g) => g.room >= cfg.callout.minLengthPx + cfg.callout.elbowPx + inset);
    const band = first
      ? above >= bandMinimum
        ? -1
        : below >= bandMinimum
          ? 1
          : 0
      : below >= bandMinimum
        ? 1
        : above >= bandMinimum
          ? -1
          : 0;
    const preferredGutter = gutters[0];
    const gutter =
      preferredGutter.room >= requested + cfg.callout.elbowPx
        ? preferredGutter
        : (complete ?? (!band ? usable : undefined));
    if (gutter) {
      const x = gutter.direction > 0 ? frame.width : 0;
      const width = Math.min(requested, gutter.room - cfg.callout.elbowPx - inset);
      const ex = x + gutter.direction * cfg.callout.elbowPx;
      const end = ex + gutter.direction * width;
      const y = first ? 0 : frame.height;
      const desired = y + (first ? -1 : 1) * cfg.callout.offsetPx;
      const ey = Math.max(top + labelHeight + 2, Math.min(bottom, desired));
      return {
        path: calloutLeader(x, y, ex, ey, end, clearance),
        left: Math.min(ex, end),
        top: ey - labelHeight - 2,
        width,
      };
    }
    // When the frame fills the viewport, the edge band is inside the frame.
    // It remains readable and bounded rather than creating a one-pixel caption.
    const side = band || (first ? -1 : 1);
    const originY = side < 0 ? 0 : frame.height;
    const originX = first ? 0 : frame.width;
    const direction = first ? 1 : -1;
    const available = Math.max(0, (right - left) / 2 - inset * 2);
    const elbow = Math.min(cfg.callout.elbowPx, available / 4);
    const width = Math.max(0, Math.min(requested, available - elbow));
    const ex = Math.max(left + inset, Math.min(right - inset, originX + direction * elbow));
    const end = Math.max(left + inset, Math.min(right - inset, ex + direction * width));
    const lineY =
      side < 0
        ? Math.max(top + labelHeight + 2, -cfg.callout.offsetPx)
        : Math.min(
            bottom,
            band
              ? frame.height + cfg.callout.offsetPx + labelHeight + 2
              : frame.height - cfg.callout.offsetPx,
          );
    return {
      path: calloutLeader(originX, originY, ex, lineY, end, clearance),
      left: Math.min(ex, end),
      top: lineY - labelHeight - 2,
      width: Math.abs(end - ex),
    };
  });
}

/** Route one horizontal baseline from the corner that owns the annotation. */
export function tokenCalloutPath(
  frame: Rect,
  joint: Point,
  end: number,
  clearance: number,
  corner?: "bottom-left",
) {
  const lower = corner === "bottom-left";
  return calloutLeader(
    lower ? 0 : frame.width,
    lower ? frame.height : 0,
    joint.x - frame.left,
    joint.y - frame.top,
    end - frame.left,
    clearance,
  );
}
