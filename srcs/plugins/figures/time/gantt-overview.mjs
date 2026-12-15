import { figureInk } from "../../dsl/presentation/figure-shapes.mjs";

/** The overview is paint, while original tasks retain independent native
 * records and exact times. Last-authored pixel coverage shares the old three
 * overview rows. A fixed pixel tree coalesces overdraw before web emission;
 * neither task count nor coincident intervals enlarge the delivered picture. */
export function ganttOverviewOutput(model, min, max, out) {
  const width = 1024,
    rows = [null, null, null],
    colors = {
      running: "overview",
      waiting: "warning",
      blocked: "failure",
      io: "source",
    };
  const assign = (node, left, right, from, to, color) => {
    if (from <= left && to >= right) return color;
    if (to <= left || from >= right) return node;
    const middle = (left + right) / 2,
      branch = typeof node === "object" && node !== null ? node : { left: node, right: node };
    branch.left = assign(branch.left, left, middle, from, to, color);
    branch.right = assign(branch.right, middle, right, from, to, color);
    return branch.left === branch.right ? branch.left : branch;
  };
  let ordinal = 0;
  for (const node of model.nodes) {
    if (!["task", "milestone"].includes(node.type)) continue;
    const row = ordinal++ % 3,
      left = (node.start - min) / (max - min),
      span = Math.max(0.002, (node.end - node.start) / (max - min));
    rows[row] = assign(
      rows[row],
      0,
      width,
      Math.max(0, Math.floor(left * width)),
      Math.min(width, Math.ceil((left + span) * width)),
      node.attributes.color || colors[node.attributes.state || "running"],
    );
  }
  const paths = new Map(),
    emit = (node, left, right, row) => {
      if (!node) return;
      if (typeof node === "string") {
        paths.set(
          node,
          (paths.get(node) ?? "") + `M${left} ${5 + row * 8}h${right - left}v6h${left - right}Z`,
        );
      } else {
        const middle = (left + right) / 2;
        emit(node.left, left, middle, row);
        emit(node.right, middle, right, row);
      }
    };
  rows.forEach((row, index) => emit(row, 0, width, index));
  return out.element(
    "div",
    {
      class: "gn-overview",
      "data-gn-overview": true,
      "aria-label": "完整时间范围概览；拖动选择时间",
      "data-search-ignore": true,
    },
    [
      out.element(
        "svg",
        { viewBox: `0 0 ${width} 32`, preserveAspectRatio: "none", "aria-hidden": "true" },
        [...paths].map(([color, d]) => out.element("path", { d, fill: figureInk(color) })),
      ),
      out.element("b", { "data-gn-window": true }),
      out.element("b", { "data-gn-brush": true, hidden: true }),
    ],
  );
}
