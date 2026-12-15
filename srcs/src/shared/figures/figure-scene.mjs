import { figureInk, figureShapePaths } from "./figure-shapes.mjs";
import { relationLabelStem, relationWirePieces } from "./relation-label-layout.mjs";
import { figureTextLines } from "./figure-text.mjs";
import { arrowHeadPoints } from "../dsl/dsl-svg-geometry.mjs";
const roleColors = { trigger: "source", command: "operation", event: "overview", view: "success" };
export function figureSvgOutput(scene, out) {
  const el = out.element,
    txt = out.text;
  const pathAttrs = (item) => ({ "data-figure-path": item.pathId || null });
  const shape = (b) => {
    const { x, y, width: w, height: h } = b,
      c = figureInk(b.item.attributes?.color || roleColors[b.item.type] || "overview");
    const attrs = {
      fill: b.mark === "container" ? "none" : `color-mix(in srgb, ${c} 6%, transparent)`,
      stroke:
        b.mark === "container"
          ? "var(--instrument-line-strong)"
          : b.item.attributes?.color || roleColors[b.item.type]
            ? c
            : "var(--instrument-line-strong)",
      "stroke-width": 1.2,
      "vector-effect": "non-scaling-stroke",
      "stroke-dasharray": b.mark === "container" ? "4 3" : null,
    };
    let children;
    if (b.mark === "interval")
      children = [
        el("rect", {
          x,
          y,
          width: w,
          height: h,
          fill: `color-mix(in srgb, ${c} 18%, var(--instrument-surface))`,
        }),
      ];
    else if (["point", "path", "span", "cause", "cause-group", "constraint", "port"].includes(b.mark))
      return null;
    else children = figureShapePaths(b.shape, b, out, attrs);
    if (b.mark === "container")
      children.push(
        el("path", {
          d: `M${x} ${y + b.headerHeight}H${x + w}`,
          stroke: "var(--instrument-line)",
          fill: "none",
          "vector-effect": "non-scaling-stroke",
        }),
      );
    return el(
      "g",
      { "data-figure-mark": b.item.id, "data-figure-node-type": b.item.type, ...pathAttrs(b.item) },
      children,
    );
  };
  const lineOutput = (line) => {
    const c = line.grid
        ? "var(--instrument-line)"
        : figureInk(
            line.item?.attributes?.color ||
              (line.item?.type === "constraint"
                ? "warning"
                : line.item?.arrow === "=>"
                  ? "operation"
                  : "neutral"),
          ),
      ps = line.points;
    const head = (a, b) => {
      const points = arrowHeadPoints(b, a, Math.min(9, Math.hypot(b.x - a.x, b.y - a.y)));
      return points.length
        ? el("path", {
            d: points.map((p, i) => (i ? "L" : "M") + p.x + " " + p.y).join("") + "Z",
            fill: c,
            class: "af-arrow",
          })
        : null;
    };
    const d = relationWirePieces(ps, line.labelBox)
      .map((piece) => piece.points.map((p, i) => (i ? "L" : "M") + p.x + " " + p.y).join(" "))
      .join(" ");
    return el(
      "g",
      {
        "data-figure-edge": line.item?.id || null,
        class: line.grid ? "af-grid" : "af-wire",
        ...(line.item ? pathAttrs(line.item) : {}),
        "data-figure-source-node": line.sourceBox?.item.id || null,
        "data-figure-target-node": line.targetBox?.item.id || null,
        "data-figure-source-path": line.sourceBox?.item.pathId || null,
        "data-figure-target-path": line.targetBox?.item.pathId || null,
      },
      [
        el("path", {
          d,
          class: "af-edge-line",
          "vector-effect": "non-scaling-stroke",
          fill: "none",
          stroke: c,
          "stroke-width":
            line.item?.kind === "emphasis" || line.item?.arrow === "=>" ? 2 : line.grid ? 1 : 1.5,
          "stroke-linejoin": "round",
          "stroke-linecap": "round",
          "stroke-dasharray": line.dashed || line.item?.arrow === "-->" ? "5 4" : null,
        }),
        line.item?.id && !line.grid
          ? el("path", {
              d,
              class: "af-edge-hit",
              fill: "none",
              stroke: "transparent",
              "stroke-width": 14,
              "vector-effect": "non-scaling-stroke",
            })
          : null,
        line.labelBox
          ? el("path", {
              d: relationLabelStem(ps, line.labelBox)
                .map((p, i) => (i ? "L" : "M") + p.x + " " + p.y)
                .join(" "),
              class: "af-label-leader",
              fill: "none",
              stroke: c,
              "stroke-width": 1,
              "vector-effect": "non-scaling-stroke",
              "pointer-events": "none",
            })
          : null,
        line.grid || line.noArrow ? null : head(ps.at(-2), ps.at(-1)),
        line.item?.arrow === "<->" ? head(ps[1], ps[0]) : null,
      ],
    );
  };
  const captions = scene.texts.map((t) => {
    const size = t.small ? scene.fontSize * 0.82 : scene.fontSize,
      lines = figureTextLines(scene, t.text, t.width, t.small);
    return el(
      "text",
      {
        x: t.x,
        y: t.y,
        "font-size": size,
        "text-anchor": t.anchor || "start",
        fill: t.color ? figureInk(t.color) : "var(--text-secondary)",
      },
      lines.map((s, i) => el("tspan", { x: t.x, dy: i ? size * 1.5 : 0 }, [txt(s)])),
    );
  });
  return el(
    "svg",
    {
      "data-figure-canvas": true,
      viewBox: `0 0 ${scene.width} ${scene.height}`,
      width: scene.width,
      height: scene.height,
      "aria-hidden": true,
    },
    [
      ...scene.regions.map((r) =>
        el(
          r.circle ? "ellipse" : "rect",
          r.circle
            ? {
                cx: r.x + r.width / 2,
                cy: r.y + r.height / 2,
                rx: r.width / 2,
                ry: r.height / 2,
                fill: figureInk(r.color),
                "data-figure-point": r.id || null,
              }
            : {
                x: r.x,
                y: r.y,
                width: r.width,
                height: r.height,
                fill: figureInk(r.color),
                "fill-opacity": 0.07,
              },
        ),
      ),
      ...scene.lines.filter((l) => l.grid).map(lineOutput),
      ...scene.boxes.map(shape),
      ...scene.boxes
        .filter((b) => b.mark === "port")
        .map((b) =>
          el("rect", {
            x: b.x + (b.portAnchorOffset || 0) - 4,
            y: b.y + b.height / 2 - 4,
            width: 8,
            height: 8,
            fill: "var(--instrument-surface)",
            stroke: "var(--link)",
            "data-figure-mark": b.item.id,
          }),
        ),
      ...scene.lines.filter((l) => !l.grid).map(lineOutput),
      ...captions,
    ],
  );
}
