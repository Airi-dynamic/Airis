import type { ReticleFrame } from "./reticle-frame";
import { cvContentViewport, cvFigureViewport } from "../overlay/cv-viewport";
import { createObstructionBeacon, obstructionBeaconRadius } from "../overlay/obstruction-beacon";
import type { ReaderRect } from "../reading/layout/reader-geometry";
import { $ } from "../util";
import { cornerArrowPath } from "./reticle-geometry";

type GuideState = {
  frame: ReticleFrame | null;
  panOrigin: ReticleFrame | null;
  figure: HTMLElement | null;
  locked: boolean;
  moving: boolean;
  beacons: boolean;
};

export function createReticleGuides(
  links: SVGSVGElement | null,
  screenViewport: () => ReaderRect,
  active: () => boolean,
  read: () => GuideState,
) {
  const SVG_NS = "http://www.w3.org/2000/svg";
  const beacons = links
    ? Array.from({ length: 4 }, () => {
        const node = createObstructionBeacon();
        links.append(node);
        return node;
      })
    : [];
  const topbar = $("topbar");
  const contentWrap = $("content-wrap");
  const linkPath = links?.querySelector<SVGPathElement>("[data-reticle-link-path]") ?? null;
  const arrowheads = document.createElementNS("http://www.w3.org/2000/svg", "path");
  arrowheads.setAttribute("class", "rt-arrowheads");
  links?.append(arrowheads);
  const panLink = document.createElementNS(SVG_NS, "path");
  panLink.setAttribute("class", "rt-pan-link");
  links?.append(panLink);
  let linkRaf = 0;
  /* 连线覆盖层使用视口坐标。框体、四角和空闲巡游直接共享逻辑几何，
     不读取动画中的 DOMRect；正文四角则直接取 content-wrap 的可视交集。
     四条线共享一次模型计算，不另建四套循环。
     content-wrap 的矩形只在滚动/缩放/布局变化时改变，动画帧之间恒定。
     因此仅在滚动/缩放时置脏重读，不会为了持续特效强制全页 style/layout。 */
  let contentBounds: ReaderRect | null = null;
  let linkFigure: HTMLElement | null = null;
  let linkFigureBounds: ReaderRect | null = null;
  let contentRectDirty = true;
  let topbarTrackingUntil = 0;
  /* 侧栏拖动/字号缩放等只改 content-wrap 尺寸、不触发 scroll/resize 的事件，
     由 ResizeObserver 兜底置脏，避免连线四角停在旧位置直到下一次滚动。 */
  const contentResize =
    typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => {
          contentRectDirty = true;
          startLinkTracking(80);
        })
      : null;
  if (contentWrap) contentResize?.observe(contentWrap);
  /* CV 各状态始终显示连线。运动期间只读取数值模型并写一个复合 path；
     锁定稳定后自动停止 rAF，空闲巡游时与动力系统同步。 */
  let linkTrackingUntil = 0;
  let lastLinkCoordinates = "";
  const updateLinks = (now: number) => {
    linkRaf = 0;

    if (!active() || document.visibilityState !== "visible" || !links || !contentWrap || !linkPath) {
      links?.classList.remove("on");
      return;
    }
    const { frame, panOrigin, figure, locked, moving, beacons: illuminated } = read();
    const keepTracking = now < linkTrackingUntil || moving;
    const screen = screenViewport();
    const refreshBounds = contentRectDirty || now < topbarTrackingUntil;
    if (refreshBounds || !contentBounds) {
      contentBounds = cvContentViewport(screen);
      contentRectDirty = false;
    }
    if (figure !== linkFigure || (figure && refreshBounds)) {
      linkFigure = figure;
      linkFigureBounds = figure ? cvFigureViewport(figure, screen) : null;
    }
    // Inside a figure the guides end at the figure's own visible camera corners.
    const content = linkFigureBounds ?? contentBounds;
    if (
      !frame ||
      content.right <= content.left ||
      content.bottom <= content.top ||
      (figure &&
        (frame.x < content.left - 0.1 ||
          frame.y < content.top - 0.1 ||
          frame.x + frame.width > content.right + 0.1 ||
          frame.y + frame.height > content.bottom + 0.1))
    ) {
      links.classList.remove("on");
    } else {
      const { x, y, width, height } = frame;
      if (panOrigin) {
        const line = `M ${panOrigin.x + panOrigin.width / 2} ${panOrigin.y + panOrigin.height / 2} L ${x + width / 2} ${y + height / 2}`;
        if (panLink.getAttribute("d") !== line) panLink.setAttribute("d", line);
        links.classList.add("viewport-pan");
      }
      const clampX = (value: number) => Math.min(screen.right, Math.max(screen.left, value));
      const clampY = (value: number) => Math.min(screen.bottom, Math.max(screen.top, value));
      const cx0 = clampX(content.left),
        cx1 = clampX(content.right);
      const cy0 = clampY(content.top),
        cy1 = clampY(content.bottom);
      const left = clampX(x),
        right = clampX(x + width);
      const top = clampY(y),
        bottom = clampY(y + height);
      const clearance = illuminated ? obstructionBeaconRadius : 0;
      const coordinates = [left, right, top, bottom, cx0, cx1, cy0, cy1, clearance]
        .map((value) => value.toFixed(1))
        .join(":");
      if (coordinates !== lastLinkCoordinates) {
        lastLinkCoordinates = coordinates;
        beacons.forEach((node, corner) => {
          const transform = `translate(${corner % 2 ? cx1 : cx0} ${corner < 2 ? cy0 : cy1})`;
          if (node.getAttribute("transform") !== transform) node.setAttribute("transform", transform);
        });
        const corners = [
          { x: left, y: top },
          { x: right, y: top },
          { x: left, y: bottom },
          { x: right, y: bottom },
        ];
        const bounds = { left: cx0, top: cy0, right: cx1, bottom: cy1 };
        linkPath.setAttribute("d", cornerArrowPath(corners, bounds, "shafts", clearance));
        arrowheads.setAttribute("d", cornerArrowPath(corners, bounds, "heads", clearance));
      }
      links.classList.add("on");
      links.classList.toggle("is-locked", locked);
    }
    if (keepTracking) linkRaf = requestAnimationFrame(updateLinks);
  };
  const startLinkTracking = (duration = 0) => {
    if (!active()) return;
    linkTrackingUntil = Math.max(linkTrackingUntil, performance.now() + duration);
    if (!linkRaf) linkRaf = requestAnimationFrame(updateLinks);
  };
  /* 主表面在正文与源码之间切换、源码工作区随栏宽重排时，content-wrap 本身
     可能一像素都没变，ResizeObserver 不会通知；四角必须另行重读。 */
  const observedShells = new WeakSet<Element>();
  for (const type of ["airi:reader-surface", "airi:workspace-changed"])
    addEventListener(type, () => {
      // 源码工作区是惰性创建的固定定位层，它随栏宽改 inset 时 content-wrap
      // 不一定变；首次出现后一并观察。
      for (const shell of document.querySelectorAll(".airi-source-reader,.reader-terminal-shell"))
        if (!observedShells.has(shell)) {
          observedShells.add(shell);
          contentResize?.observe(shell);
        }
      contentRectDirty = true;
      startLinkTracking(260);
    });
  if (topbar) {
    new MutationObserver(() => {
      contentRectDirty = true;
      topbarTrackingUntil = performance.now() + 320;
      startLinkTracking(320);
    }).observe(topbar, {
      attributes: true,
      attributeFilter: ["class", "style"],
    });
  }

  function pause() {
    if (linkRaf) cancelAnimationFrame(linkRaf);
    linkRaf = 0;
  }
  function stop() {
    pause();
    linkTrackingUntil = 0;
    lastLinkCoordinates = "";
    links?.classList.remove("on", "is-locked");
  }
  // Explicit geometry commits paint the guides in the same frame, consuming
  // any queued redraw instead of leaving a second motion clock running.
  function paint() {
    pause();
    updateLinks(performance.now());
  }
  function invalidate() {
    contentRectDirty = true;
  }
  return { track: startLinkTracking, pause, paint, stop, invalidate };
}
