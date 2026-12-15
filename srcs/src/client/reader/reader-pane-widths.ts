import { DEFAULTS } from "./preferences/defaults";

export type PaneSide = "left" | "right";
export type ReaderPanes = Record<PaneSide, { open: boolean; w: number }>;

function outlineWidth(available: number, requested: number, ratio?: number) {
  return ratio ? Math.min(requested, Math.round(available * ratio)) : requested;
}

/** An automatic outline shares the column with prose, its hierarchy and the
 * map. Reserve about 36 full-width characters plus the two edge gutters.
 * Never budget from the current article width: docking changes that width. */
export function canDockOutline(
  panes: ReaderPanes,
  space: { available: number; map: number; textSize: number; outlineRatio?: number },
): boolean {
  const { available, map, textSize, outlineRatio } = space;
  const left = outlineWidth(available, panes.left.w, outlineRatio);
  return available - map - left >= 40 * textSize;
}

/** One allocation for initial layout, resize and the divider preview. Stored
 * widths are preferences. Fitting a smaller window must never overwrite them. */
export function readerPaneWidths(
  panes: ReaderPanes,
  space: {
    available: number;
    map: number;
    rightEdge: number;
    hasRightPane: boolean;
    drawer: boolean;
    outlineRatio?: number;
  },
) {
  const { paneMinW, minCenter, minCenterRatio } = DEFAULTS.layout;
  const { available, map, rightEdge, hasRightPane, drawer, outlineRatio } = space;
  const center = Math.max(minCenter, available * minCenterRatio);
  const budget = available - map - center - rightEdge;
  const outlineLimit = outlineWidth(available, Infinity, outlineRatio);
  const leftLimit = (right: number) =>
    Math.min(outlineLimit, Math.max(paneMinW, budget - (hasRightPane ? right : 0)));
  const left = drawer || !panes.left.open ? 0 : Math.min(panes.left.w, leftLimit(paneMinW));
  const rightLimit = Math.max(paneMinW, budget - left);
  const right = drawer || !hasRightPane ? panes.right.w : Math.min(panes.right.w, rightLimit);
  return {
    left,
    right,
    // Keep the other open pane still while previewing a drag.
    resize(side: PaneSide, requested: number) {
      const limit = side === "left" ? leftLimit(panes.right.open ? right : paneMinW) : rightLimit;
      return Math.min(limit, Math.max(paneMinW, Math.round(requested)));
    },
  };
}
