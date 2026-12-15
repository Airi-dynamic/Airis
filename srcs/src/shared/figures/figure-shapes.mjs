/** Semantic outlines used by topology and measured analytical scenes. */
export function figureShapePaths(
  shape,
  { x, y, width: w, height: h },
  out,
  attrs,
  { cap = 12, queueGap = 9 } = {},
) {
  const el = out.element;
  if (shape === "circle")
    return [el("ellipse", { cx: x + w / 2, cy: y + h / 2, rx: w / 2, ry: h / 2, ...attrs })];
  if (shape === "diamond")
    return [
      el("path", {
        d: `M${x + w / 2} ${y}L${x + w} ${y + h / 2}L${x + w / 2} ${y + h}L${x} ${y + h / 2}Z`,
        ...attrs,
      }),
    ];
  if (shape === "cylinder")
    return [
      el("path", {
        d: `M${x} ${y + cap}a${w / 2} ${cap} 0 0 1 ${w} 0v${h - 2 * cap}a${w / 2} ${cap} 0 0 1 ${-w} 0Z`,
        ...attrs,
      }),
      el("ellipse", { cx: x + w / 2, cy: y + cap, rx: w / 2, ry: cap, ...attrs }),
    ];
  return [
    el("rect", { x, y, width: w, height: h, rx: shape === "round" ? 8 : 0, ...attrs }),
    ...(shape === "queue"
      ? [3, 2, 1].map((t) =>
          el("path", {
            d: `M${x + w - queueGap * t} ${y}v${h}`,
            fill: "none",
            stroke: attrs.stroke,
            "vector-effect": "non-scaling-stroke",
          }),
        )
      : []),
  ];
}
export function figureShapeOutput(shape, out) {
  return out.element(
    "svg",
    { class: "dg-shape", viewBox: "0 0 100 100", preserveAspectRatio: "none", "aria-hidden": "true" },
    figureShapePaths(
      shape,
      { x: 1, y: 1, width: 98, height: 98 },
      out,
      {
        fill: "color-mix(in srgb,var(--dg-node-ink,var(--border)) 8%,var(--instrument-surface))",
        stroke: "var(--dg-node-ink,var(--border))",
        "stroke-width": 1.2,
        "vector-effect": "non-scaling-stroke",
      },
      { cap: 11, queueGap: 6 },
    ),
  );
}
export const figureInk = (value) =>
  value?.startsWith("#")
    ? value
    : "var(--" +
      ({
        operation: "accent",
        neutral: "text-secondary",
        overview: "ctx-overview",
        source: "link",
        structure: "structure-secondary",
        success: "ctx-success",
        warning: "ctx-retry",
        failure: "ctx-failure",
      }[value] || "border") +
      ")";
