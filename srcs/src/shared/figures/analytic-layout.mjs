import { quadrantPlotWidth } from "./quadrant-geometry.mjs";
/** Domain layouts share measured CSS-pixel boxes with the reader and its native mirror. */
import { figureTime, figureTicks } from "./figure-time.mjs";
import { textWidth } from "../text-width.mjs";
import { figureTextLineCount, figureTextWidth, iterateFigureTextLines } from "./figure-text.mjs";
import { routeFigureEdge, intersects, shapeBoundary } from "./figure-geometry.mjs";
import { createRelationLabelIndex, planRelationLabels } from "./relation-label-layout.mjs";
import { chooseChainRows } from "./chain-row-layout.mjs";
import { indexStructureLayout } from "./structure-layout-index.mjs";
const label = (n) => n.label?.source ?? n.label ?? "";
const details = (n) => !!(n.annotations?.note || n.annotations?.sources?.length);
export const createFigureScene = (options = {}) => ({
  width: 0,
  height: 0,
  boxes: [],
  lines: [],
  texts: [],
  regions: [],
  fontSize: options.fontSize || 17,
  available: options.available || 1000,
  measures: options.measures || {},
  measureText: options.measureText,
});
function size(scene, item, kind = "node", cap = 300) {
  const actual = scene.measures[kind + ":" + item.id];
  if (actual) return { ...actual };
  const units = textWidth(label(item));
  const width = Math.min(
    cap,
    Math.max(kind === "label" ? 60 : 110, units * scene.fontSize * 0.53 + (details(item) ? 58 : 28)),
  );
  const height = Math.max(
    details(item) ? 44 : 34,
    Math.ceil((units * scene.fontSize * 0.53) / Math.max(30, width - (details(item) ? 58 : 28))) *
      scene.fontSize *
      1.58 +
      16,
  );
  const shape = item.attributes?.shape;
  return {
    width,
    height:
      height * (shape === "diamond" ? 1.9 : shape === "circle" ? 1.5 : 1) + (shape === "cylinder" ? 24 : 0),
  };
}
export function box(scene, item, x, y, width, height, extra = {}) {
  // Most domain layouts have already measured both dimensions. Do not scan
  // an unmounted member's complete label again merely to place that box.
  const s =
    width == null || height == null
      ? size(scene, item, extra.mark === "constraint" ? "constraint" : "node")
      : null;
  const b = {
    item,
    x,
    y,
    width: width ?? s.width,
    height: height ?? s.height,
    shape: item.attributes?.shape || "rect",
    ...extra,
  };
  scene.boxes.push(b);
  return b;
}
export const caption = (scene, x, y, text, extra = {}) => scene.texts.push({ x, y, text, ...extra });
export function connect(scene, source, target, item, rail = []) {
  const endpoint = (b) => {
    if (b.mark !== "port") return b;
    return (b.interfaceAnchor ??= {
      ...b,
      x: b.x + (b.portAnchorOffset || 0) - 4,
      y: b.y + b.height / 2 - 4,
      width: 8,
      height: 8,
      shape: "rect",
      mark: "port-anchor",
    });
  };
  scene.lines.push({ sourceBox: endpoint(source), targetBox: endpoint(target), item, preferred: rail });
}
const plain = (scene, points, extra = {}) =>
  scene.lines.push({ points, noArrow: true, skipLabel: true, ...extra });
// One declared interface has one 8px marker. Only its short terminal branch
// zone may be shared; the rest of each relationship remains an independent wire.
function trimTerminalBranches(points, start, end) {
  const trim = (points, distance) => {
    let index = 1;
    for (; index < points.length; index++) {
      const a = points[index - 1],
        b = points[index];
      const length = Math.abs(b.x - a.x) + Math.abs(b.y - a.y);
      if (length > distance) {
        const ratio = distance / length;
        return [{ x: a.x + (b.x - a.x) * ratio, y: a.y + (b.y - a.y) * ratio }, ...points.slice(index)];
      }
      distance -= length;
    }
    return [];
  };
  let result = start ? trim(points, 28) : points;
  if (end) result = trim([...result].reverse(), 28).reverse();
  return result;
}
function finish(scene, { separateWires = false } = {}) {
  const links = scene.lines.filter((line) => line.sourceBox),
    fixedLabels = scene.lines.flatMap((line) => (line.fixedLabelBox ? [line.fixedLabelBox] : [])),
    obstacles = links.length
      ? [
          ...scene.boxes
            .filter((b) => b.mark !== "container")
            .map((b) =>
              b.mark === "port" ? { ...b, x: b.x + (b.portAnchorOffset ? 0 : 12), width: b.width - 12 } : b,
            ),
          ...scene.boxes
            .filter((b) => b.mark === "container")
            .map((b) =>
              b.heading
                ? { ...b.heading, x: b.x + b.heading.x, y: b.y + b.heading.y }
                : { x: b.x, y: b.y, width: b.width, height: b.headerHeight },
            ),
          ...scene.boxes.flatMap((b) => (b.interfaceAnchor ? [b.interfaceAnchor] : [])),
        ]
      : [],
    paths = [];
  const degrees = new Map(),
    used = new Map();
  for (const l of scene.lines) if (l.sourceBox) degrees.set(l.sourceBox, (degrees.get(l.sourceBox) || 0) + 1);
  const routed = [];
  // Establish all routes before placing labels, so labels avoid future wires too.
  for (const l of links) {
    const index = used.get(l.sourceBox) || 0;
    used.set(l.sourceBox, index + 1);
    const routingPaths =
      separateWires === true
        ? routed
            .map((prior) => {
              const shared = (box) =>
                box.mark === "port-anchor" && (box === l.sourceBox || box === l.targetBox);
              return trimTerminalBranches(prior.points, shared(prior.sourceBox), shared(prior.targetBox));
            })
            .filter((points) => points.length > 1)
        : paths;
    l.points = routeFigureEdge(
      l.sourceBox,
      l.targetBox,
      [...obstacles, ...fixedLabels],
      scene.width,
      scene.height,
      l.fixedLabelBox ? [] : l.preferred,
      {
        paths: routingPaths,
        // A declared interface has one real marker. Its tiny terminal stem may
        // coincide; the free route still sees every earlier relationship.
        offset: (index - ((degrees.get(l.sourceBox) || 1) - 1) / 2) * 10,
        sourceFaces:
          l.sourceBox.mark === "port-anchor"
            ? [l.sourceBox === l.targetBox ? 3 : l.sourceBox.portAnchorOffset ? 0 : 1]
            : null,
        targetFaces:
          l.targetBox.mark === "port-anchor"
            ? [l.sourceBox === l.targetBox ? 2 : l.targetBox.portAnchorOffset ? 0 : 1]
            : null,
        separateWires,
      },
    );
    paths.push(l.points);
    routed.push(l);
  }
  const containers = scene.boxes.filter((b) => b.mark === "container");
  const captionObstacles = [
    ...obstacles,
    ...containers.flatMap((b) =>
      [
        { x: b.x, y: b.y, width: b.width, height: 0 },
        { x: b.x, y: b.y + b.height, width: b.width, height: 0 },
        { x: b.x, y: b.y, width: 0, height: b.height },
        { x: b.x + b.width, y: b.y, width: 0, height: b.height },
      ].map((border) => ({ ...border, enclosureBorder: true })),
    ),
  ];
  const placed = [];
  const jobs = links
    .filter((line) => label(line.item))
    .map((line) => {
      const contains = (frame, box) =>
        box.x >= frame.x - 1 &&
        box.y >= frame.y - 1 &&
        box.x + box.width <= frame.x + frame.width + 1 &&
        box.y + box.height <= frame.y + frame.height + 1;
      const region = containers
        .filter((frame) => contains(frame, line.sourceBox) && contains(frame, line.targetBox))
        .sort((a, b) => b.depth - a.depth)[0];
      return {
        id: line.item.id,
        points: line.points,
        size: size(scene, line.item, "label", 320),
        // The static renderer wraps the full inline label to its assigned width.
        // Re-measure narrower alternatives only when the natural width cannot fit.
        wrapSizes: scene.measures["label:" + line.item.id]
          ? undefined
          : () => [240, 180, 132].map((width) => size(scene, line.item, "label", width)),
        region,
        preferred: line.fixedLabelBox,
      };
    });
  const placements = planRelationLabels(
    jobs,
    createRelationLabelIndex(captionObstacles, placed, paths),
    placed,
  );
  for (const line of links) line.labelBox = placements.get(line.item.id);
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  const include = (x, y, width = 0, height = 0) => {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x + width);
    bottom = Math.max(bottom, y + height);
  };
  for (const group of [scene.boxes, scene.regions, placed])
    for (const b of group) include(b.x, b.y, b.width, b.height);
  for (const line of scene.lines) for (const p of line.points) include(p.x, p.y);
  for (const t of scene.texts) {
    const f = t.small ? scene.fontSize * 0.82 : scene.fontSize;
    let width = -Infinity,
      count = 0;
    for (const line of iterateFigureTextLines(scene, t.text, t.width, t.small)) {
      width = Math.max(width, figureTextWidth(scene, line, t.small));
      count++;
    }
    include(
      t.x - (t.anchor === "middle" ? width / 2 : t.anchor === "end" ? width : 0),
      t.y - f,
      width,
      count * f * 1.5,
    );
  }
  left -= 24;
  top -= 24;
  right += 24;
  bottom += 24;
  const moved = new Set();
  const shift = (p) => {
    if (!moved.has(p)) {
      moved.add(p);
      p.x -= left;
      p.y -= top;
    }
  };
  scene.boxes.forEach(shift);
  scene.regions.forEach(shift);
  scene.texts.forEach(shift);
  scene.lines.forEach((l) => {
    l.points.forEach(shift);
    if (l.labelBox) shift(l.labelBox);
  });
  scene.width = right - left;
  scene.height = bottom - top;
  return scene;
}
function timing(scene, model) {
  const objects = model.nodes.filter((n) => n.type === "object"),
    constraints = model.nodes.filter((n) => n.type === "constraint");
  const times = model.nodes.flatMap((n) => [n.start, n.end, n.at, n.until]).filter(Number.isFinite);
  const min = Math.min(...times),
    max = Math.max(min + 1, ...times);
  const nameWidth = Math.min(220, Math.max(100, ...objects.map((n) => size(scene, n).width)));
  const plotLeft = nameWidth + 36,
    plotWidth = Math.max(620, Math.min(1200, scene.available - plotLeft - 48));
  const at = (t) => plotLeft + ((t - min) / (max - min)) * plotWidth;
  const lanes = [];
  const tags = constraints.map((n) => {
    const timeLabel =
      n.until === undefined
        ? figureTime(n.at, model.config.unit)
        : figureTime(n.at, model.config.unit) + "–" + figureTime(n.until, model.config.unit);
    const item = { ...n, label: timeLabel + " · " + label(n) },
      s = size(scene, item, "constraint", 330);
    const x = Math.max(plotLeft, Math.min(plotLeft + plotWidth - s.width, at(n.at) - s.width / 2));
    let lane = 0;
    while (lanes[lane]?.some((b) => intersects(b, { x, y: 0, ...s }, 12))) lane++;
    (lanes[lane] ??= []).push({ x, y: 0, ...s });
    return { n, timeLabel, s, x, lane };
  });
  const heights = lanes.map((l) => Math.max(...l.map((b) => b.height)) + 20),
    ys = [];
  let y = 12;
  heights.forEach((h) => {
    ys.push(y);
    y += h;
  });
  const axis = y + 28,
    plotTop = axis + 28,
    rows = new Map();
  let bottom = plotTop;
  for (const n of objects) {
    rows.set(n.id, bottom);
    caption(scene, 12, bottom + 27, label(n), { width: nameWidth });
    bottom += Math.max(
      64,
      size(scene, n).height + 18,
      figureTextLineCount(scene, label(n), nameWidth) * scene.fontSize * 1.5 + 24,
    );
  }
  for (const tick of figureTicks(min, max, model.config.unit)) {
    const t = typeof tick === "number" ? tick : (tick.time ?? tick.value);
    if (!Number.isFinite(t)) continue;
    plain(
      scene,
      [
        { x: at(t), y: axis + 7 },
        { x: at(t), y: bottom - 10 },
      ],
      { grid: true },
    );
    if (
      (!constraints.some((n) => Math.abs(at(n.at) - at(t)) < scene.fontSize * 2) &&
        !constraints.some(
          (n) => n.until !== undefined && Math.abs(at(n.until) - at(t)) < scene.fontSize * 2,
        )) ||
      t === min ||
      t === max
    )
      caption(scene, at(t), axis, figureTime(t, model.config.unit), {
        small: true,
        anchor: t === min ? "start" : t === max ? "end" : "middle",
      });
  }
  for (const n of model.nodes.filter((n) => n.type === "interval")) {
    const width = at(n.end) - at(n.start),
      s = size(scene, n);
    const b = box(
      scene,
      n,
      at(n.start),
      rows.get(n.parent),
      width,
      Math.max(40, scene.fontSize * 1.58 + 12),
      { mark: "interval", shape: "rect", narrow: width < s.width },
    );
    if (b.narrow) (scene.narrowIntervals ??= []).push(n.id);
  }
  const tagBoxes = tags.map((tag) =>
    box(scene, tag.n, tag.x, ys[tag.lane], tag.s.width, tag.s.height, {
      mark: "constraint",
      timeLabel: tag.timeLabel,
    }),
  );
  for (const [index, tag] of tags.entries()) {
    const { n } = tag,
      b = tagBoxes[index];
    const exact = at(n.at),
      end = n.until === undefined ? exact : at(n.until),
      rail = axis - 12;
    const ink = { item: n, noArrow: true, skipLabel: true };
    const target = {
      x: n.until === undefined ? exact : (exact + end) / 2,
      y: n.until === undefined ? axis + 9 : axis - 12,
      width: 0,
      height: 0,
    };
    const route = routeFigureEdge(
      b,
      target,
      tagBoxes.filter((other) => other !== b),
      plotLeft + plotWidth,
      bottom,
      [],
      { sourceFaces: [2], clearance: 4 },
    );
    plain(scene, route, ink);
    plain(
      scene,
      [
        { x: exact - 4, y: axis + 9 },
        { x: exact + 4, y: axis + 9 },
      ],
      ink,
    );
    if (n.until !== undefined) {
      plain(
        scene,
        [
          { x: exact, y: rail + 5 },
          { x: exact, y: rail },
          { x: end, y: rail },
          { x: end, y: rail + 5 },
        ],
        ink,
      );
      scene.regions.push({
        x: exact,
        y: plotTop,
        width: end - exact,
        height: bottom - plotTop - 10,
        color: n.attributes.color || "warning",
      });
      plain(
        scene,
        [
          { x: end, y: axis + 9 },
          { x: end, y: bottom - 10 },
        ],
        { ...ink, dashed: true },
      );
    }
    const from = rows.get(n.attributes.from),
      to = rows.get(n.attributes.to);
    if (from !== undefined) {
      const intervalHeight = Math.max(40, scene.fontSize * 1.58 + 12);
      const a = { x: exact, y: from + (to > from ? intervalHeight : 0) },
        z = { x: exact, y: to + (to > from ? 0 : intervalHeight) };
      plain(scene, [a, z], { ...ink, noArrow: false, dashed: true });
      plain(
        scene,
        [
          { x: exact - 4, y: a.y },
          { x: exact + 4, y: a.y },
        ],
        ink,
      );
    } else
      plain(
        scene,
        [
          { x: exact, y: axis + 9 },
          { x: exact, y: bottom - 10 },
        ],
        { ...ink, dashed: true },
      );
  }
  scene.width = plotLeft + plotWidth + 24;
  scene.height = bottom + 16;
}
function eventmodel(scene, model) {
  const roles = ["trigger", "command", "event", "view"],
    names = ["触发者 / 界面", "处理命令", "已发生的事件", "查询结果 / 状态"];
  const stages = [...new Set(model.nodes.map((n) => n.stage))].sort((a, b) => a - b),
    lookup = new Map();
  const sizes = new Map(model.nodes.map((n) => [n.id, size(scene, n)]));
  const gap = Math.max(
    72,
    ...model.edges.filter((e) => label(e)).map((e) => Math.min(size(scene, e, "label").width + 30, 180)),
  );
  const xs = new Map(),
    roleWidth = Math.max(...names.map((name) => figureTextWidth(scene, name))) + 32;
  let x = roleWidth;
  for (const stage of stages) {
    xs.set(stage, x);
    x +=
      Math.max(140, ...model.nodes.filter((n) => n.stage === stage).map((n) => sizes.get(n.id).width)) + gap;
  }
  let y = 54;
  for (let ri = 0; ri < roles.length; ri++) {
    const role = roles[ri];
    let rowHeight = Math.max(
      48,
      figureTextLineCount(scene, names[ri], roleWidth - 32) * scene.fontSize * 1.5 + 16,
    );
    for (const stage of stages) {
      let yy = y;
      for (const n of model.nodes.filter((n) => n.type === role && n.stage === stage)) {
        const s = sizes.get(n.id);
        lookup.set(n.id, box(scene, n, xs.get(stage), yy, s.width, s.height));
        yy += s.height + 24;
      }
      rowHeight = Math.max(rowHeight, yy - y);
    }
    caption(scene, 12, y + 25, names[ri], {
      width: roleWidth - 32,
      color: ["source", "operation", "overview", "success"][ri],
    });
    y += rowHeight + 28;
    plain(
      scene,
      [
        { x: roleWidth - 12, y: y - 14 },
        { x: x - gap, y: y - 14 },
      ],
      { grid: true },
    );
  }
  for (const stage of stages) caption(scene, xs.get(stage), 24, "阶段 " + stage, { small: true });
  scene.width = x - gap + 24;
  scene.height = y;
  for (const e of model.edges) connect(scene, lookup.get(e.source), lookup.get(e.target), e);
}
function structure(scene, model) {
  const index = indexStructureLayout(model, label, (edge) => size(scene, edge, "label")),
    { children, portGap, edgeGap, rowGap, ordered } = index,
    lookup = new Map(),
    sizes = new Map(),
    labelPlans = new Map();
  const labelSize = (edge) => index.labelSize(edge);
  const maximum = (items, value, initial = 0) => {
    let result = initial;
    for (const item of items) result = Math.max(result, value(item));
    return result;
  };
  const measureOne = (n) => {
    if (sizes.has(n.id)) return sizes.get(n.id);
    const content = children(n.id).filter((k) => k.type !== "port"),
      ports = children(n.id).filter((k) => k.type === "port"),
      own = size(scene, n),
      ss = content.map((child) => sizes.get(child.id));
    const hasContents = content.length > 0 || ports.length > 0,
      headerHeight = Math.max(40, own.height + (hasContents ? 24 : 0)),
      width = Math.max(
        own.width + 40,
        maximum(ss, (s) => s.footprint + 48),
        maximum(ports, (p) => size(scene, p).width + 48),
      );
    const height =
      content.length || ports.length
        ? headerHeight +
          20 +
          ss.reduce((v, s, at) => v + s.height + index.memberGap(content[at].id), 0) +
          ports.reduce((v, p) => v + size(scene, p).height + portGap(p), 0)
        : own.height;
    let s = {
      width: content.length || ports.length ? width : own.width,
      height,
      headerHeight,
      footprint: content.length || ports.length ? width : own.width,
      outboard: 0,
      channel: 0,
      rows: null,
    };
    // Flat objects with many interfaces read as an interface bank beside their
    // state, rather than forcing every interface below the last member.
    const internal = index.internal(n.id);
    if (
      ports.length >= 2 &&
      content.length &&
      content.every((child) => !children(child.id).length) &&
      internal.length >= 3
    ) {
      // The 8px marker has a 16px stem. A label starts beyond that
      // complete stem, even when unequal label heights straddle the port.
      const channel = maximum(internal, (edge) => (label(edge) ? labelSize(edge).width + 72 : 0), 160);
      const outboard = maximum(ports, (port) => size(scene, port).width) + 20;
      const compactWidth = Math.max(own.width + 40, channel + maximum(ss, (child) => child.width) + 48);
      const portIds = new Set(ports.map((port) => port.id));
      const labelsByPort = new Map();
      for (const edge of internal) {
        if (edge.source === edge.target || !label(edge)) continue;
        const owner = portIds.has(edge.source) ? edge.source : edge.target;
        if (!portIds.has(owner)) continue;
        let labels = labelsByPort.get(owner);
        if (!labels) labelsByPort.set(owner, (labels = []));
        labels.push(edge);
      }
      const rows = ports.map((port) => {
        const labels = labelsByPort.get(port.id) ?? [];
        const labelsHeight =
          labels.reduce((sum, edge) => sum + labelSize(edge).height, 0) + Math.max(0, labels.length - 1) * 12;
        const height = Math.max(size(scene, port).height, labelsHeight);
        return { port, labels, labelsHeight, height };
      });
      const compactHeight =
        headerHeight +
        24 +
        Math.max(
          ss.reduce((sum, child) => sum + child.height + 28, 0),
          rows.reduce((sum, row) => sum + row.height + 24, 0),
        );
      const cost = (w, h) => w * h + Math.max(0, w - scene.available) * h * 2 + h * h * 0.35;
      const stackedFootprint =
        width + maximum(internal, (edge) => (label(edge) ? labelSize(edge).width + 48 : 0));
      if (cost(compactWidth + outboard, compactHeight) < cost(stackedFootprint, height))
        s = {
          width: compactWidth,
          height: compactHeight,
          headerHeight,
          footprint: compactWidth + outboard,
          outboard,
          channel,
          rows,
        };
    }
    // Adjacent contained objects share a member field; leaf fields retain their
    // authored vertical order. Keep the interface-bank layout when it is chosen.
    if (!s.rows && content.length > 1 && content.every((child) => children(child.id).length)) {
      const placements = new Map();
      const limit = Math.max(
        maximum(ss, (child) => child.footprint),
        Math.min(960, scene.available - 96),
      );
      let x = 0,
        y = 0,
        row = 0,
        extent = 0;
      content.forEach((child, at) => {
        const measured = ss[at];
        if (x && x + measured.footprint > limit) {
          y += row + 40;
          x = 0;
          row = 0;
        }
        placements.set(child.id, { x, y });
        extent = Math.max(extent, x + measured.footprint);
        row = Math.max(row, measured.height);
        x += measured.footprint + 40;
      });
      s.width = Math.max(
        own.width + 40,
        extent + 48,
        maximum(ports, (p) => size(scene, p).width + 48),
      );
      s.footprint = s.width;
      s.contentHeight = y + row + 28;
      s.height =
        headerHeight +
        20 +
        s.contentHeight +
        ports.reduce((v, p) => v + size(scene, p).height + portGap(p), 0);
      s.placements = placements;
    }
    if (hasContents) s.heading = { x: 20, y: 12, width: own.width, height: own.height };
    sizes.set(n.id, s);
    return s;
  };
  const measure = (node) => {
    if (sizes.has(node.id)) return sizes.get(node.id);
    const pending = [{ node, next: 0, children: children(node.id) }];
    while (pending.length) {
      const frame = pending.at(-1);
      if (frame.next < frame.children.length) {
        const child = frame.children[frame.next++];
        if (child.type !== "port" && !sizes.has(child.id))
          pending.push({ node: child, next: 0, children: children(child.id) });
      } else {
        measureOne(frame.node);
        pending.pop();
      }
    }
    return sizes.get(node.id);
  };
  const place = (node, x, y, depth = 0) => {
    const frame = (n, x, y, depth) => {
      const s = measure(n),
        kids = children(n.id);
      const placed = box(scene, n, x, y, s.width, s.height, {
        mark: kids.length ? "container" : "node",
        headerHeight: s.headerHeight,
        ...(s.heading ? { heading: s.heading } : {}),
        depth,
      });
      // The enclosure carries containment; declared relationships meet the
      // object's own measured heading, shared with its native presentation.
      lookup.set(
        n.id,
        s.heading
          ? { ...placed, ...s.heading, x: x + s.heading.x, y: y + s.heading.y, mark: "heading" }
          : placed,
      );
      return { n, x, y, depth, s, kids, next: 0, yy: y + s.headerHeight + 12 };
    };
    // Retain only the ancestor cursor stack. Content subtrees precede their
    // parent's interfaces exactly as before, without a JS call-stack limit.
    const pending = [frame(node, x, y, depth)];
    while (pending.length) {
      const current = pending.at(-1),
        { s, kids, x, y, depth } = current;
      let child;
      while (current.next < kids.length) {
        const candidate = kids[current.next++];
        if (candidate.type !== "port") {
          child = candidate;
          break;
        }
      }
      if (child) {
        const measured = measure(child),
          local = s.placements?.get(child.id),
          childY = local ? y + s.headerHeight + 12 + local.y : current.yy;
        current.yy = local
          ? y + s.headerHeight + 12 + s.contentHeight
          : current.yy + measured.height + index.memberGap(child.id);
        pending.push(
          frame(child, x + 24 + s.channel + measured.outboard + (local?.x ?? 0), childY, depth + 1),
        );
        continue;
      }
      let yy = current.yy;
      if (s.rows) {
        yy = y + s.headerHeight + 12;
        for (const row of s.rows) {
          const ps = size(scene, row.port);
          lookup.set(
            row.port.id,
            box(scene, row.port, x - ps.width, yy + (row.height - ps.height) / 2, ps.width, ps.height, {
              mark: "port",
              portAnchorOffset: ps.width,
            }),
          );
          let labelY = yy + (row.height - row.labelsHeight) / 2;
          for (const edge of row.labels) {
            const ls = labelSize(edge);
            labelPlans.set(edge.id, { x: x + 40, y: labelY, width: ls.width, height: ls.height });
            labelY += ls.height + 12;
          }
          yy += row.height + 24;
        }
      } else
        for (const port of kids) {
          if (port.type !== "port") continue;
          const ps = size(scene, port);
          lookup.set(port.id, box(scene, port, x - 1, yy, ps.width, ps.height, { mark: "port" }));
          yy += ps.height + portGap(port);
        }
      pending.pop();
    }
  };
  let x = 24,
    y = 24,
    rowHeight = 0,
    maxWidth = 0;
  for (const n of ordered) {
    const s = measure(n);
    if (x > 24 && x + s.footprint > Math.max(1000, scene.available)) {
      y += rowHeight + rowGap;
      x = 24;
      rowHeight = 0;
    }
    place(n, x + s.outboard, y);
    x += s.footprint + edgeGap;
    rowHeight = Math.max(rowHeight, s.height);
    maxWidth = Math.max(maxWidth, x - edgeGap + 24);
  }
  scene.width = maxWidth;
  scene.height = y + rowHeight + 24;
  for (const edge of model.edges) {
    const source = lookup.get(edge.source),
      target = lookup.get(edge.target),
      labelBox = labelPlans.get(edge.id);
    if (!labelBox) {
      connect(scene, source, target, edge);
      continue;
    }
    const mid = labelBox.y + labelBox.height / 2;
    const rail = [
      { x: labelBox.x - 12, y: mid },
      { x: labelBox.x + labelBox.width + 12, y: mid },
    ];
    if (!source.portAnchorOffset) rail.reverse();
    connect(scene, source, target, edge, rail);
    scene.lines.at(-1).fixedLabelBox = labelBox;
  }
}
/** @typedef {{ x: number, y: number, width: number, height: number }} QuadrantBox */
/** @typedef {{ x: number, y: number, count: number }} QuadrantCluster */
/** @typedef {
 * { kind: "init", fixed: QuadrantBox[], marks: Iterable<QuadrantBox>, bounds: QuadrantBox } |
 * { kind: "clear", candidates: QuadrantBox[], allowed: boolean[] } |
 * { kind: "append", box: QuadrantBox } |
 * { kind: "cluster", x: number, y: number } |
 * { kind: "captions", emit: (cluster: QuadrantCluster) => void }
 * } QuadrantPlacementQuery */
/** @returns {Generator<QuadrantPlacementQuery, void, boolean[] | undefined>} */
export function* quadrantPlacement(scene, model) {
  const x = 62,
    w = quadrantPlotWidth(scene.available),
    yTitle = "↑ " + model.config["y-axis"].replace(/低\s*→\s*高/, "低至高"),
    y = Math.max(56, 24 + figureTextLineCount(scene, yTitle, w) * scene.fontSize * 1.5 + 16),
    h = Math.max(380, Math.min(540, w * 0.6));
  const fixed = [];
  const names = ["top-left", "top-right", "bottom-left", "bottom-right"],
    defaults = ["X 低 · Y 高", "X 高 · Y 高", "X 低 · Y 低", "X 高 · Y 低"];
  for (let i = 0; i < 4; i++) {
    const xx = x + ((i % 2) * w) / 2,
      yy = y + (Math.floor(i / 2) * h) / 2;
    scene.regions.push({
      x: xx,
      y: yy,
      width: w / 2,
      height: h / 2,
      color: ["overview", "source", "operation", "structure"][i],
    });
    caption(scene, xx + 14, yy + 24, model.config[names[i]] || defaults[i], {
      small: true,
      width: w / 2 - 28,
    });
    fixed.push({
      x: xx,
      y: yy,
      width: w / 2,
      height: Math.max(
        36,
        24 +
          figureTextLineCount(scene, model.config[names[i]] || defaults[i], w / 2 - 28, true) *
            scene.fontSize *
            0.82 *
            1.5,
      ),
    });
  }
  plain(
    scene,
    [
      { x, y: y + h },
      { x: x + w, y: y + h },
    ],
    { grid: true },
  );
  plain(
    scene,
    [
      { x, y },
      { x, y: y + h },
    ],
    { grid: true },
  );
  plain(
    scene,
    [
      { x: x + w / 2, y },
      { x: x + w / 2, y: y + h },
    ],
    { grid: true },
  );
  plain(
    scene,
    [
      { x, y: y + h / 2 },
      { x: x + w, y: y + h / 2 },
    ],
    { grid: true },
  );
  caption(scene, x, 24, yTitle, { width: w });
  caption(scene, x + w / 2, y + h + 58, model.config["x-axis"], { anchor: "middle", width: w });
  for (const [tx, ty, text, anchor] of [
    [x - 16, y + h, "0", "end"],
    [x - 16, y + 14, "1", "end"],
    [x + w, y + h + 25, "1", "end"],
  ])
    caption(scene, tx, ty, text, { small: true, anchor });
  const marks = function* () {
    for (const n of model.nodes)
      yield { x: x + n.x * w - 6, y: y + (1 - n.y) * h - 6, width: 12, height: 12 };
  };
  yield { kind: "init", fixed, marks: marks(), bounds: { x, y, width: w, height: h } };
  let legendWidth = -Infinity;
  for (const n of model.nodes) legendWidth = Math.max(legendWidth, size(scene, n, "node", 240).width);
  let legendColumn = 0,
    legendY = y;
  for (const [i, n] of model.nodes.entries()) {
    const px = x + n.x * w,
      py = y + (1 - n.y) * h,
      s = size(scene, n, "node", 240);
    scene.regions.push({
      x: px - 5,
      y: py - 5,
      width: 10,
      height: 10,
      color: n.attributes.color || "operation",
      circle: true,
      id: n.id,
    });
    const candidates = [
      { x: px + 16, y: py - s.height / 2 },
      { x: px - s.width - 16, y: py - s.height / 2 },
      { x: px - s.width / 2, y: py - s.height - 16 },
      { x: px - s.width / 2, y: py + 16 },
    ].map((p) => ({ ...p, ...s }));
    const allowed = candidates.map(
      (b) => b.x >= x && b.x + b.width <= x + w && b.y >= y + 36 && b.y + b.height <= y + h,
    );
    const clear = yield { kind: "clear", candidates, allowed };
    const fit = candidates.find((_, index) => allowed[index] && clear[index]);
    if (!fit && legendY + s.height > y + h && legendY > y) {
      legendColumn++;
      legendY = y;
    }
    const b = box(
      scene,
      n,
      fit?.x ?? x + w + 30 + legendColumn * (legendWidth + 20),
      fit?.y ?? legendY,
      s.width,
      s.height,
      { mark: "point" },
    );
    if (fit) {
      yield { kind: "append", box: { x: b.x, y: b.y, width: b.width, height: b.height } };
      plain(scene, [{ x: px, y: py }, shapeBoundary(b, { x: px, y: py })], { grid: true });
    } else {
      legendY += b.height + 8;
      b.index = i + 1;
      b.external = true;
      yield { kind: "cluster", x: px, y: py };
    }
  }
  yield {
    kind: "captions",
    emit: (c) => caption(scene, c.x + 12, c.y - 12, c.count > 1 ? c.count + " 项" : "•", { small: true }),
  };
  scene.width = x + w + 24;
  scene.height = y + h + 72;
}
/** The server's static projection drives the same placement protocol. The
 * reader supplies authenticated spatial pages instead of resident arrays. */
function quadrant(scene, model) {
  const plan = quadrantPlacement(scene, model),
    occupied = [],
    clusters = [];
  let answer, marks;
  for (let next = plan.next(); !next.done; next = plan.next(answer)) {
    const query = next.value;
    answer = undefined;
    if (query.kind === "init") {
      occupied.push(...query.fixed);
      marks = [...query.marks];
    } else if (query.kind === "clear")
      answer = query.candidates.map(
        (b, at) =>
          query.allowed[at] &&
          !occupied.some((a) => intersects(a, b, 8)) &&
          !marks.some((a) => intersects(a, b, 8)),
      );
    else if (query.kind === "append") occupied.push(query.box);
    else if (query.kind === "cluster") {
      let cluster = clusters.find((c) => Math.hypot(c.x - query.x, c.y - query.y) < 32);
      if (!cluster) {
        cluster = { x: query.x, y: query.y, count: 0 };
        clusters.push(cluster);
      }
      cluster.count++;
    } else for (const cluster of clusters) query.emit(cluster);
  }
}
export { finish as finishAnalyticScene };
function fishbone(scene, model) {
  const roots = [],
    byParent = new Map(),
    sizes = new Map();
  for (const node of model.nodes) {
    if (!node.parent) roots.push(node);
    else {
      let siblings = byParent.get(node.parent);
      if (!siblings) byParent.set(node.parent, (siblings = []));
      siblings.push(node);
    }
  }
  const children = (id) => byParent.get(id) ?? [];
  const frame = (node) => {
    const own = size(scene, node, "node", 235);
    return { node, own, at: 0, width: own.width, childrenHeight: 0 };
  };
  // Retain the original pre-order native size reads and post-order sums,
  // without recursive calls or rescanning all nodes for each parent.
  for (const root of roots) {
    const pending = [frame(root)];
    while (pending.length) {
      const current = pending.at(-1),
        kids = children(current.node.id);
      if (current.at < kids.length) {
        pending.push(frame(kids[current.at++]));
        continue;
      }
      const value = {
        own: current.own,
        width: current.width,
        height: current.own.height + current.childrenHeight,
      };
      sizes.set(current.node.id, value);
      pending.pop();
      const parent = pending.at(-1);
      if (parent) {
        parent.width = Math.max(parent.width, value.width + 24);
        parent.childrenHeight = parent.childrenHeight + value.height + 14;
      }
    }
  }
  const columns = Math.ceil(roots.length / 2),
    widths = Array.from(
      { length: columns },
      (_, i) => Math.max(...roots.slice(i * 2, i * 2 + 2).map((n) => sizes.get(n.id).width)) + 130,
    );
  let up = 100,
    down = 100;
  roots.forEach((node, index) => {
    const height = sizes.get(node.id).height + 70;
    if (index % 2) down = Math.max(down, height);
    else up = Math.max(up, height);
  });
  const cy = up + 24;
  const twig = (n, top, right, target, color) => {
    const begin = (node, top, right, target, color) => {
      const { own } = sizes.get(node.id),
        b = box(scene, node, right - own.width, top, own.width, own.height, { mark: "cause" }),
        mid = b.y + b.height / 2,
        branch = { x: right + 10, y: mid };
      plain(scene, [{ x: right, y: mid }, branch, target], { item: { attributes: { color } } });
      return { node, right, branch, color, at: 0, y: top + own.height + 14 };
    };
    const pending = [begin(n, top, right, target, color)];
    while (pending.length) {
      const current = pending.at(-1),
        kids = children(current.node.id);
      if (current.at === kids.length) {
        pending.pop();
        continue;
      }
      const child = kids[current.at++],
        y = current.y;
      current.y += sizes.get(child.id).height + 14;
      pending.push(
        begin(child, y, current.right - 24, current.branch, child.attributes.color || current.color),
      );
    }
  };
  let columnLeft = 24,
    totalWidth = 0;
  roots.forEach((root, i) => {
    const col = Math.floor(i / 2);
    if (i % 2 === 0) {
      columnLeft = 24 + totalWidth;
      totalWidth += widths[col];
    }
    const left = columnLeft,
      w = widths[col],
      r = sizes.get(root.id),
      upper = i % 2 === 0;
    const top = upper ? cy - r.height - 56 : cy + 56,
      tip = { x: left + w - 90, y: upper ? top + r.own.height : top },
      join = { x: left + w - 24, y: cy },
      color = root.attributes.color || ["operation", "overview", "source"][i % 3];
    box(
      scene,
      root,
      tip.x - r.own.width / 2,
      upper ? top : top + r.height - r.own.height,
      r.own.width,
      r.own.height,
      { mark: "cause-group" },
    );
    const end = upper ? tip : { x: tip.x, y: top + r.height - r.own.height };
    plain(scene, [end, join], { item: { attributes: { color } } });
    let y = upper ? top + r.own.height + 18 : top;
    for (const child of children(root.id)) {
      const center = y + sizes.get(child.id).own.height / 2,
        t = (center - end.y) / (join.y - end.y || 1),
        attach = { x: end.x + (join.x - end.x) * t, y: center };
      twig(child, y, attach.x - 18, attach, child.attributes.color || color);
      y += sizes.get(child.id).height + 14;
    }
  });
  const endX = 24 + totalWidth,
    effect = {
      id: "effect",
      label: model.config.effect,
      annotations: { sources: [] },
      attributes: { color: "operation" },
    },
    es = size(scene, effect);
  box(scene, effect, endX, cy - es.height / 2, es.width, es.height);
  plain(
    scene,
    [
      { x: 24, y: cy },
      { x: endX, y: cy },
    ],
    { noArrow: false, item: { id: "spine", arrow: "->" } },
  );
  scene.width = endX + es.width + 24;
  scene.height = cy + down + 24;
}

export function layoutAnalytic(model, options = {}) {
  const scene = createFigureScene(options);
  ({ quadrant, eventmodel, intervals: timing, fishbone, structure })[model.dialect](scene, model);
  return finish(scene, {
    separateWires: model.dialect === "structure",
  });
}
export function layoutConnectedChain(model, options = {}) {
  const scene = createFigureScene(options),
    lookup = new Map();
  const pair = (edge) => JSON.stringify([edge.source, edge.target].sort());
  const connectionsByPair = new Map();
  for (const edge of model.connections ?? []) {
    const key = pair(edge);
    if (!connectionsByPair.has(key)) connectionsByPair.set(key, []);
    connectionsByPair.get(key).push(edge);
  }
  let y = 24,
    maxWidth = 0;
  for (const path of model.paths) {
    const titleItem = { ...path, attributes: {}, pathId: path.id },
      ts = size(scene, titleItem);
    box(scene, titleItem, 24, y, ts.width, ts.height, { mark: "path" });
    y += ts.height + 16;
    const sizes = path.steps.map((n) => size(scene, n)),
      gaps = path.links.map((edge) => {
        const parallel = connectionsByPair.get(pair(edge)) ?? [];
        // Both directions need a continuous shaft and a caption in the
        // channel. Reserve their width before deciding where to fold the row.
        const widths = [edge, ...parallel].filter(label).map((item) => size(scene, item, "label").width);
        return Math.max(54, ...widths.map((width) => width + 24 + parallel.length * 24));
      });
    const rows = chooseChainRows(
      path,
      sizes.map((s) => s.width),
      gaps,
      Math.max(460, scene.available - 72),
      { lonely: 70, splitSpan: 140, unusedDivisor: 2500 },
    );
    const rowBoxes = [],
      betweenRows = new Map();
    for (let ri = 0; ri < rows.length; ri++) {
      const [start, end, width] = rows[ri],
        height = Math.max(...sizes.slice(start, end + 1).map((s) => s.height));
      const activeSpans = path.spans.filter((s) => s.startIndex <= end && s.endIndex >= start),
        spanHeight = activeSpans.reduce((v, s) => v + size(scene, s, "node").height + 12, 0);
      let x = ri % 2 ? width + 24 : 24;
      const nodeY = y + spanHeight;
      for (let i = start; i <= end; i++) {
        if (ri % 2) x -= sizes[i].width;
        const n = path.steps[i];
        lookup.set(
          n.id,
          box(
            scene,
            { ...n, attributes: {}, pathId: path.id },
            x,
            nodeY + (height - sizes[i].height) / 2,
            sizes[i].width,
            sizes[i].height,
          ),
        );
        if (ri % 2) x -= gaps[i] || 0;
        else x += sizes[i].width + (gaps[i] || 0);
      }
      rowBoxes.push({ start, end, y, nodeY, width, activeSpans });
      // Labels need their own channel, but an unlabelled row does not need
      // the old unconditional 80px band. Include cross-path handoffs leaving
      // this row: their labels must fit before the next path starts.
      const rowIds = new Set(path.steps.slice(start, end + 1).map((step) => step.id));
      const rowLinks = [
        ...path.links.slice(start, end),
        ...(model.connections ?? []).filter((edge) => rowIds.has(edge.source) || rowIds.has(edge.target)),
      ];
      const nextLink = path.links[end],
        nextLabel = nextLink && label(nextLink) ? size(scene, nextLink, "label", 320) : null;
      const channelHeight = Math.max(
        scene.fontSize * 1.75,
        nextLabel ? nextLabel.height + 24 : 0,
        ...rowLinks.filter((edge) => label(edge)).map((edge) => size(scene, edge, "label").height + 24),
      );
      // A labelled turn belongs in the channel between its two rows. Reserve
      // that space before routing so a downstream caption cannot widen the
      // leading gutter for every path in the figure.
      if (nextLabel)
        betweenRows.set(nextLink.id, {
          ...nextLabel,
          y: nodeY + height + (channelHeight - nextLabel.height) / 2,
          right: 24 + Math.max(width, rows[ri + 1][2]),
        });
      y = nodeY + height + channelHeight;
      maxWidth = Math.max(maxWidth, width + 48);
    }
    for (const edge of path.links) {
      const source = lookup.get(edge.source),
        target = lookup.get(edge.target),
        channel = betweenRows.get(edge.id);
      connect(scene, source, target, { ...edge, pathId: path.id });
      if (!channel) continue;
      const { right, ...labelBox } = channel,
        center = (source.x + source.width / 2 + target.x + target.width / 2) / 2,
        x = Math.max(24, Math.min(right - labelBox.width, center - labelBox.width / 2));
      scene.lines.at(-1).fixedLabelBox = { ...labelBox, x };
      maxWidth = Math.max(maxWidth, x + labelBox.width + 24);
    }
    for (const span of path.spans) {
      let made = false;
      for (const row of rowBoxes.filter((r) => span.startIndex <= r.end && span.endIndex >= r.start)) {
        const subset = path.steps
          .slice(Math.max(span.startIndex, row.start), Math.min(span.endIndex, row.end) + 1)
          .map((n) => lookup.get(n.id));
        const left = Math.min(...subset.map((b) => b.x)),
          right = Math.max(...subset.map((b) => b.x + b.width)),
          s = size(scene, span),
          by =
            row.y +
            row.activeSpans
              .slice(0, row.activeSpans.indexOf(span))
              .reduce((v, s) => v + size(scene, s).height + 12, 0) +
            s.height +
            4;
        plain(
          scene,
          [
            { x: left, y: by + 6 },
            { x: left, y: by },
            { x: right, y: by },
            { x: right, y: by + 6 },
          ],
          { grid: true },
        );
        if (!made) {
          box(
            scene,
            { ...span, attributes: {}, pathId: path.id },
            left,
            by - s.height - 4,
            Math.max(s.width, 80),
            s.height,
            { mark: "span" },
          );
          made = true;
        }
      }
    }
    y += 24;
  }
  scene.width = maxWidth;
  scene.height = y;
  model.connections.forEach((e) => connect(scene, lookup.get(e.source), lookup.get(e.target), e));
  return finish(scene, { separateWires: true });
}
