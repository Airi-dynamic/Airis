import { type matchedPairs, sameLine, type Pair } from "./bracket-pairs";
import { add, type mountBracketHeader, phase, trace } from "./bracket-header";

export function createBracketPlot(
  strip: ReturnType<typeof mountBracketHeader>,
  pre: HTMLElement,
  svg: SVGSVGElement,
  { pairs, codeRows, lines: sourceLines, ends }: ReturnType<typeof matchedPairs>,
) {
  const map = strip.layout();
  const origin = svg.getBoundingClientRect();
  const source = pre.getBoundingClientRect();
  const anchor = map.y - strip.slot.getBoundingClientRect().top;
  let mapY = map.y - origin.top;
  const scroll = () => {
    mapY = strip.position() + anchor - svg.getBoundingClientRect().top;
  };
  // Monaco scrolls the rendered surface, leaving the source ranges in place.
  const offset = pre.hasAttribute("data-code-active")
    ? Number(pre.dataset.codeScrollLeft ?? 0) - pre.scrollLeft
    : 0;
  const first = sourceLines[0].getBoundingClientRect();
  const margin = first.left - origin.left + pre.scrollLeft;
  const left = source.left - origin.left;
  const top = source.top - origin.top;
  const lineHeight = parseFloat(getComputedStyle(pre.querySelector("code")!).lineHeight) || first.height;
  const centers = sourceLines.map((line, i) => {
    const rect = line.getBoundingClientRect();
    return rect.height
      ? rect.top + rect.height / 2 - origin.top
      : first.top + first.height / 2 - origin.top + i * lineHeight;
  });
  const point = (end: Pair["open"]) => {
    if (!end.range) return { x: margin, y: centers[end.row], width: 0 };
    const rect = end.range.getBoundingClientRect();
    return {
      x: rect.left + rect.width / 2 - origin.left - offset,
      y: rect.top + rect.height / 2 - origin.top,
      width: rect.width,
    };
  };
  svg.replaceChildren();

  const guide = add(svg, "svg", {
    x: left,
    y: top,
    width: source.width,
    height: source.height,
    viewBox: [left, top, source.width, source.height].join(" "),
    overflow: "hidden",
  });
  const lineMark = add(guide, "path", { class: "rt-pair-current" });
  const rowLink = add(svg, "g", { class: "rt-pair-links", "data-following": "" });
  const rowLeader = add(rowLink, "path", { class: "rt-pair-leaders" });
  const rowTick = add(rowLink, "path", { class: "rt-pair-ticks" });
  const links = add(svg, "g", { class: "rt-pair-links" });
  const leaders = add(links, "path", { class: "rt-pair-leaders" });
  const ticks = add(links, "path", { class: "rt-pair-ticks" });
  const edge = Math.min(10, lineHeight * 0.44);
  const rows = codeRows.map((range) => range.getBoundingClientRect());
  const starts = rows.map((rect) => rect.left - origin.left - offset);
  const right = left + source.width - 6;
  const visible = (x: number) => x >= margin - 2 && x <= right;
  const clamp = (x: number) => Math.max(margin, Math.min(right, x));
  type Point = ReturnType<typeof point>;
  function drawGuide(marks: SVGGElement, pair: Pair, a: Point, b: Point) {
    const { open, close } = pair;
    const single = sameLine(pair);
    if (!visible(a.x) && !visible(b.x) && (single || starts[open.row] > right || b.x < margin)) return;
    // Put nested calls on independent baselines within the line's leading.
    const baseline = single ? Math.min(lineHeight * 0.49, edge + 1.2) : edge;
    for (const p of [a, b]) {
      if ((p === a ? open : close).edge) continue;
      const endpoint = p === a ? marks : add(marks, "g", { class: "rt-pair-close" });
      if (visible(p.x)) {
        add(endpoint, "rect", { x: p.x - 4.5, width: 9, y: p.y - edge, height: edge * 2 });
        add(endpoint, "path", { d: `M${p.x - 4} ${p.y + baseline - 2}v2h8v-2`, class: "rt-pair-cap" });
      } else {
        const dir = p.x > right ? 1 : -1;
        add(endpoint, "path", {
          d: `M${clamp(p.x) - dir * 4} ${p.y + edge - 4}l${dir * 4} 4l${-dir * 4} 4`,
          class: "rt-pair-cap",
        });
      }
    }
    let indent = starts[open.row] ?? right;
    for (let row = open.row + 1; row <= close.row; row++) {
      if (starts[row] < indent) indent = starts[row];
    }
    const lane = Math.max(margin - 5, Math.min(right, indent) - 6);
    const start = a.y - edge;
    const end = b.y + lineHeight / 2;
    if (open.edge || close.edge) {
      const y = open.edge ? start : end;
      const dy = open.edge ? 3 : -3;
      const group = open.edge ? marks : add(marks, "g", { class: "rt-pair-close" });
      add(group, "path", { class: "rt-pair-edge", d: `M${lane - 3} ${y + dy}l3 ${-dy}l3 ${dy}` });
    }
    const d = single
      ? `M${clamp(b.x)} ${b.y + baseline}H${clamp(a.x)}`
      : (close.edge ? `M${lane} ${end}` : `M${clamp(b.x)} ${b.y + edge}H${lane + 4}l-4 -4`) +
        (open.edge ? `V${start}` : `V${a.y + edge + 4}l4 -4H${clamp(a.x)}`);
    const route = add(marks, "path", {
      d,
      pathLength: 1,
      class: single ? "rt-pair-route is-short" : "rt-pair-route",
    });
    for (const p of single || close.edge ? [a] : open.edge ? [b] : [a, b]) {
      add(marks, "path", { class: "rt-pair-row", d: `M${left + 9} ${p.y - 4}l4 4l-4 4` });
    }
    return route;
  }
  const records = pairs.map((pair) => {
    const { open, close, depth } = pair;
    const a = point(open),
      b = point(close);
    const marks = add(guide, "g", { "data-level": depth % 5 });
    const pending = add(marks, "path", { class: "rt-pair-pending" });

    const route = drawGuide(marks, pair, a, b);
    return { a, b, marks, route, pending, name: pair.name };
  });
  const locate = (x: number, y: number, hover: boolean, wholeRow: boolean) => {
    if (x < left || x > left + source.width || y < top || y > top + source.height) return;
    const row = centers.findIndex((center) => Math.abs(y - center) <= lineHeight / 2);
    if (row < 0) return;
    const rect = rows[row];
    const last = rect && rect.right - origin.left - offset;
    // Ignore the padding used for author comments. A hit in either margin
    // inherits the structure at that end of the code, even on blank lines.
    const column = rect ? Math.max(starts[row], Math.min(last - 0.5, x)) : x;
    let glyph = -1,
      containing = -1,
      closest = -1;
    let distance = hover ? 6.5 : 14,
      gap = Infinity;
    records.forEach(({ a, b, name }, i) => {
      const { open, close } = pairs[i];
      if (row < open.row || row > close.row) return;
      for (const p of [a, b]) {
        const end = p === a ? open : close;
        if (end.edge || row !== end.row) continue;
        const delta = Math.abs(x - p.x);
        if (delta < distance && visible(p.x)) {
          distance = delta;
          glyph = i;
        }
      }
      if (!wholeRow) return;
      // Pairs are stored in closing order, so the first enclosing interval
      // is the deepest. Siblings on the same row are resolved by column.
      const lo = row === open.row && !open.edge ? a.x - (name.length + 0.5) * a.width : -Infinity;
      const hi = row === close.row && !close.edge ? b.x + b.width / 2 : Infinity;
      const near = Math.max(0, lo - column, column - hi);
      if (!near && containing < 0) containing = i;
      if (near < gap) {
        gap = near;
        closest = i;
      }
    });
    const index = glyph >= 0 ? glyph : containing >= 0 ? containing : wholeRow ? closest : -1;
    return { index, row: wholeRow ? row : undefined };
  };
  // Between two delimiters the notch moves through the same source rows
  // as the pointer. No arc is invented for a line outside every scope.
  const position = (row: number, index: number) => {
    if (!ends.length) return row;
    const pair = pairs[index];
    if (pair) {
      if (sameLine(pair)) return (pair.open.order + pair.close.order) / 2;
      if (pair.open.row === row && !pair.open.edge) return pair.open.order;
      if (pair.close.row === row && !pair.close.edge) return pair.close.order;
    }
    const next = ends.findIndex((end) => end.row > row || (end.row === row && end.edge !== "start"));
    if (next === 0) return -0.35;
    if (next === -1) return ends.length - 0.65;
    const previous = ends[next - 1].row;
    return next - 1 + (row - previous + 1) / (ends[next].row - previous + 2);
  };
  // Like the word spectrum, connect just the current sample. The two ends
  // map to their own glyphs even if the closer is indented less than the opener.
  const connect = (index: number, opening: boolean) => {
    const { a, b } = records[index];
    const { open, close, depth } = pairs[index];
    const y = mapY;
    let lines = "",
      marks = "";
    const attach = (source: Point, order: number) => {
      const x = map.x(order) - origin.left;
      const top = source.y - edge;
      if (!visible(source.x) || y >= top) return;
      marks += `M${source.x - 4.5} ${top + 3}v-3h9v3`;
      if (opening) {
        lines += `M${source.x - 4.5} ${top}L${x - 2} ${y}M${source.x + 4.5} ${top}L${x + 2} ${y}`;
      } else lines += `M${source.x} ${top}L${x} ${y}`;
      marks += `M${x - 2} ${y}h4`;
    };
    if (!open.edge) attach(a, open.order);
    if (!opening && !close.edge) attach(b, close.order);
    links.dataset.level = String(depth % 5);
    leaders.setAttribute("d", lines);
    ticks.setAttribute("d", marks);
  };
  const paint = (index: number, order?: number, row?: number) => {
    const ordinal = row === undefined ? undefined : position(row, index);
    strip.paint(index, order, row, ordinal);
    const opening = order !== undefined && pairs[index]?.open.order === order;
    const cursor = opening ? records[index]?.a : records[index]?.b;
    const hit = pairs[index];
    records.forEach(({ marks, pending, a }, i) => {
      const pair = pairs[i];
      const state = phase(pair, pairs[index], order);
      marks.dataset.level = String(pair.depth % 5);
      if (sameLine(pair)) {
        // Keep the closest four levels distinct at text size. On deeper
        // calls the window slides inward, leaving the outer caps in place.
        const shift = hit?.open.row === pair.open.row ? Math.max(0, hit.inlineLevel - 3) : 0;
        const lane = pair.inlineLevel - shift;
        marks.toggleAttribute("data-caps-only", lane < 0 || lane > 3);
        marks.style.setProperty(
          "--pair-offset",
          -Math.min(3, Math.max(0, lane)) * Math.min(1.65, edge * 0.15) + "px",
        );
      }
      if (state === "pending" && cursor) {
        // Extend the indent only through the line read so far.
        const lane = Math.max(margin - 5, (starts[pair.open.row] ?? margin) - 6);
        const start = `M${clamp(a.x)} ${a.y + edge}`;
        const d = pair.open.edge
          ? `M${lane} ${a.y - edge}V${cursor.y}`
          : cursor.y > a.y + edge
            ? `${start}H${lane + 4}l-4 4V${cursor.y}`
            : `${start}H${clamp(cursor.x)}`;
        pending.setAttribute("d", d);
      }
      if (marks.dataset.phase !== state) marks.dataset.phase = state;
    });
    guide.toggleAttribute("data-tracking", index >= 0 && order === undefined);
    guide.toggleAttribute("data-following", row !== undefined);
    links.toggleAttribute("data-scanning", order !== undefined);
    rowLeader.removeAttribute("d");
    rowTick.removeAttribute("d");
    const between =
      row !== undefined &&
      (!hit || ((hit.open.edge || row !== hit.open.row) && (hit.close.edge || row !== hit.close.row)));
    links.toggleAttribute("data-following", row !== undefined && !between);
    if (row !== undefined && ordinal !== undefined) {
      lineMark.setAttribute("d", `M${left + 4} ${centers[row] - 5}v10`);
      for (const mark of [lineMark, rowLink]) {
        if (hit) mark.dataset.level = String(hit.depth % 5);
        else mark.removeAttribute("data-level");
      }
      if (between) {
        const x = clamp(starts[row] ?? margin);
        const y = centers[row] - edge;
        rowTick.setAttribute("d", `M${x + 5} ${y}h-5v5`);
        if (mapY < y) rowLeader.setAttribute("d", `M${x} ${y}L${map.x(ordinal) - origin.left} ${mapY}`);
      }
    } else lineMark.removeAttribute("d");
    if (index >= 0) connect(index, opening);
    else {
      leaders.removeAttribute("d");
      ticks.removeAttribute("d");
      links.removeAttribute("data-level");
    }
  };
  const highlight = (index: number, x?: number, y?: number) => {
    const { a, b, route, pending } = records[index];
    const fromOpen =
      x !== undefined && y !== undefined && Math.hypot(x - a.x, y - a.y) < Math.hypot(x - b.x, y - b.y);
    if (route) {
      if (x === undefined) {
        // The return stroke runs over the unresolved guide so the parent
        // stays in view until the stroke reaches the original opener.
        pending.setAttribute("d", route.getAttribute("d")!);
        pending.animate([{ opacity: 0.76 }, { opacity: 0 }], { duration: 205 });
      }
      trace(route, fromOpen, x === undefined ? 205 : 195);
    }
    if (x === undefined) return;
    strip.highlight(index, fromOpen);
    // After the fast pass, give the reader time to follow the route itself.
    links.animate([{ opacity: 0.85 }, { opacity: 0.85, offset: 0.4 }, {}], {
      duration: 410,
      easing: "ease-out",
    });
  };
  return { paint, locate, highlight, scroll };
}
