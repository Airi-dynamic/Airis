import { PUBLIC_CONFIG } from "../../shared/public-config";
import { readerCodeExcerpt, excerptHeaderBottom, excerptOverview } from "../code/excerpt-interaction";
import { cvTargetViewport } from "../overlay/cv-viewport";
import type { ReaderRect } from "../reading/layout/reader-geometry";

/** SVG's client rectangle omits the stroke of a straight horizontal/vertical
 * path. Preserve the actual pointer target instead of promoting a painted wire
 * to its whole scroll container merely because one geometric axis is zero. */
export function reticleTargetRect(element: Element): DOMRect {
  const rect = element.getBoundingClientRect();
  if (
    !(element instanceof SVGGraphicsElement) ||
    (rect.width >= 1 && rect.height >= 1) ||
    (rect.width === 0 && rect.height === 0)
  )
    return rect;
  const style = getComputedStyle(element);
  const stroke = parseFloat(style.strokeWidth);
  if (style.stroke === "none" || !Number.isFinite(stroke) || stroke <= 0) return rect;
  const matrix = element.getScreenCTM();
  if (!matrix) return rect;
  const fixed = style.vectorEffect === "non-scaling-stroke";
  const padX = rect.width < 1 ? (stroke * (fixed ? 1 : Math.hypot(matrix.a, matrix.c))) / 2 : 0;
  const padY = rect.height < 1 ? (stroke * (fixed ? 1 : Math.hypot(matrix.b, matrix.d))) / 2 : 0;
  return new DOMRect(rect.x - padX, rect.y - padY, rect.width + padX * 2, rect.height + padY * 2);
}
/** Prose and reader frames already lay out their own visible edges. */
export function reticleTargetPadding(element: Element, fallback: number): number {
  return element.matches(
    "article.content p, .custom-block, .reader-block-shell, .section-head, .document-title, .source-context, .review-diff, [data-reader-dsl-edge]",
  )
    ? 0
    : fallback;
}

/* 目标过大（几乎占满整个视口）才拒绝锁定。旧阈值 45% 会把整段代码块、
   高而宽的定制图块当成“结构容器”拒掉，导致它们永远无法被识别框锁定。
   正文区宽度受左右栏限制通常 ≤ 视口一半，90% 只在极窄窗口 + 双栏折叠时
   才可能触及，正常阅读下不会误伤任何离散元素。 */
export const tooLarge = (r: DOMRect) => r.width > innerWidth * 0.9 && r.height > innerHeight * 0.9;

/** Publishing the lock mounts the source strip synchronously. Observe the
 * resulting chrome and projection as one unit, including when scans restart. */
export function createExcerptObserver(onLayout: () => void) {
  const observer = new ResizeObserver(onLayout);
  let excerpt: HTMLElement | null = null;
  let details: Element | null = null;
  const observe = () => {
    observer.disconnect();
    if (!excerpt) return;
    observer.observe(excerpt);
    const title = details?.querySelector(":scope > .reader-block-toggle");
    const strip = details && excerptOverview(details)?.firstElementChild;
    if (title) observer.observe(title);
    if (strip) observer.observe(strip);
  };
  const changes = new MutationObserver(() => {
    observe();
    onLayout();
  });
  return (target: Element | null) => {
    const next = readerCodeExcerpt(target);
    if (next === excerpt) return;
    changes.disconnect();
    excerpt = next;
    details = excerpt?.closest("details.reader-block") ?? null;
    if (details) changes.observe(excerptOverview(details) ?? details, { childList: true });
    observe();
  };
}

type TargetGeometry =
  | { kind: "unavailable-control" | "oversized" | "hidden" }
  | { kind: "offscreen"; edge: "top" | "bottom"; bounds: ReaderRect }
  | { kind: "visible"; left: number; top: number; width: number; height: number; clipped: boolean };

/** Resolve the painted area once. Callers own the policy for retaining
 * pinned, acquiring or offscreen targets. */
export function measureReticleTarget(
  target: Element,
  mode: "control" | "pinned" | "hover",
  viewport: ReaderRect,
): TargetGeometry {
  const excerpt = mode === "control" ? null : readerCodeExcerpt(target);
  const rawRect = reticleTargetRect(excerpt ?? target);
  if (
    mode === "control" &&
    (rawRect.width < 1 || rawRect.height < 1 || getComputedStyle(target).visibility === "hidden")
  )
    return { kind: "unavailable-control" };
  // 树形 DSL 的行目标只覆盖节点与说明两列。来源打开后第三列属于
  // 独立的定位卡片，取景框若仍使用整行矩形会把卡片也染成当前行。
  const sourceColumn =
    target.matches(".xt-row") && target.closest(".xt.is-tree-source-visible")
      ? target.querySelector<HTMLElement>(":scope > .xt-tree-sources")
      : null;
  const sourceLeft = sourceColumn?.getBoundingClientRect().left;
  const r =
    sourceLeft !== undefined && sourceLeft > rawRect.left + 10
      ? new DOMRect(
          rawRect.left,
          rawRect.top,
          Math.min(rawRect.width, sourceLeft - rawRect.left - 8),
          rawRect.height,
        )
      : rawRect;

  if (mode === "hover" && !excerpt && tooLarge(r)) return { kind: "oversized" };
  if (r.width < 1 || r.height < 1) return { kind: "hidden" };
  /* 目标框只能出现在目标所属区域的真实可视交集内。正文、左目录与右目录
       各自使用自己的边界，三者的内容顶部仍避开标题栏；顶栏自身使用完整
       屏幕边界。这样侧栏元素不会被裁到正文之外，局部滚动后的半可见目标
       也不会穿出所在区域。 */
  const pad = reticleTargetPadding(target, PUBLIC_CONFIG.appearance.cv.paddingPx);
  const bounds = cvTargetViewport(excerpt ?? target, true, viewport);
  const left = Math.max(r.left - pad, bounds.left);
  const top = Math.max(r.top - pad, bounds.top, excerpt ? excerptHeaderBottom(excerpt) : -Infinity);
  const right = Math.min(r.right + pad, bounds.right);
  const bottom = Math.min(r.bottom + pad, bounds.bottom);
  if (right - left < 2 || bottom - top < 2) {
    if (r.bottom <= bounds.top) return { kind: "offscreen", edge: "top", bounds };
    if (r.top >= bounds.bottom) return { kind: "offscreen", edge: "bottom", bounds };
    return { kind: "hidden" };
  }
  return {
    kind: "visible",
    left,
    top,
    width: right - left,
    height: bottom - top,
    clipped: left > r.left - pad || top > r.top - pad || right < r.right + pad || bottom < r.bottom + pad,
  };
}
