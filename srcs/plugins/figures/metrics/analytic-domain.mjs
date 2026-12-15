/** Author-relative, immutable domains. Geometry and browser state do not enter these records. */
import {
  splitDslBlockLines,
  iterateDslBlockLines,
  createDslAnnotations,
  addDslAnnotation,
} from "../../dsl/syntax/dsl-annotation-model.mjs";
import { createDslSourceMap } from "../../dsl/syntax/dsl-model-source.mjs";
import { compileAnnotatedText, validateAnnotatedText } from "../../dsl/syntax/dsl-inline-model.mjs";
import { prepareAnnotationText, validateAnnotationText } from "../../dsl/syntax/dsl-annotation-text.mjs";
import {
  freezeDomainRecord,
  isDeeplyFrozenRecord,
  assertRelativeRange,
} from "../../domain/domain-record.mjs";
import { treeFenceTitle } from "../../markdown/tree-fence-meta.mjs";
import { figureCounterBounds } from "../../../src/shared/figures/figure-counter.mjs";

export const analyticKinds = Object.freeze({
  gantt: "甘特图",
  quadrant: "象限图",
  eventmodel: "事件建模图",
  intervals: "时间约束图",
  fishbone: "鱼骨图",
  structure: "结构交互图",
});
export const figureShapes = Object.freeze(["rect", "round", "cylinder", "diamond", "circle", "queue"]);
export const figureColors = Object.freeze([
  "operation",
  "overview",
  "source",
  "structure",
  "success",
  "warning",
  "failure",
]);
export const validFigureColor = (value) =>
  typeof value === "string" && (figureColors.includes(value) || /^#[a-fA-F0-9]{6}$/u.test(value));
const idPattern = /^[A-Za-z_][A-Za-z0-9_.-]*$/u;
const types = {
  gantt: ["track", "task", "milestone", "counter"],
  quadrant: ["point"],
  eventmodel: ["trigger", "command", "event", "view"],
  intervals: ["object", "interval", "constraint"],
  fishbone: ["cause"],
  structure: ["object", "member", "port"],
};
const configuration = {
  gantt: ["unit"],
  quadrant: ["x-axis", "y-axis", "top-left", "top-right", "bottom-left", "bottom-right"],
  eventmodel: [],
  intervals: ["unit"],
  fishbone: ["effect"],
  structure: [],
};
const roles = { noteRole: "prose", sourceNoteRole: "prose" },
  certified = new WeakSet();
const attributesFor = (kind, type) => {
  if (kind === "gantt")
    return (
      {
        track: ["color"],
        task: ["start", "end", "after", "track", "state", "budget", "color"],
        milestone: ["start", "after", "track", "color"],
        counter: ["samples", "metric_unit", "color"],
      }[type] || ["color"]
    );
  if (kind === "eventmodel") return type === "edge" ? ["color"] : ["stage", "color", "shape"];
  if (kind === "intervals") return type === "constraint" ? ["at", "until", "from", "to", "color"] : ["color"];
  if (kind === "structure") return type === "edge" ? ["color"] : ["color", "shape"];
  return ["color"];
};
export class AnalyticSyntaxError extends Error {
  constructor(message, line = 1) {
    super(message);
    this.name = "AnalyticSyntaxError";
    this.dslLine = line;
  }
}
const fail = (line, message) => {
  throw new AnalyticSyntaxError(message, line);
};
const decimal = (value, line) => {
  if (
    typeof value !== "string" ||
    !/^-?(?:\d+(?:\.\d+)?|\.\d+)$/u.test(value) ||
    !Number.isFinite(Number(value))
  )
    fail(line, "需要有限十进制数");
  return Number(value);
};
const time = (value, unit, line) => {
  if (unit !== "date") return decimal(value, line);
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) fail(line, "日期必须为 YYYY-MM-DD");
  const ms = Date.parse(value + "T00:00:00Z");
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) fail(line, "日期不存在");
  return ms / 86400000;
};
const numeric = (n, key, raw, unit) => {
  const value = time(raw, unit, n.origin.start.line);
  if (n[key] !== value) fail(n.origin.start.line, "时间数值与作者声明不一致");
};
const nodePattern =
  /^(task|milestone|track|counter|trigger|command|event|view|object|constraint|cause|member|port)\s+(\S+):\s*(.+)$/u;

/** Finalized syntax declarations. Attributes finish before a node or edge is
 * yielded; cross-record references and domain constraints are certified by
 * the final IR consumer. Structure keeps only its current declaration and
 * ancestor cursor, plus the ID sets needed by the existing identity grammar. */
export function* parseAnalyticRecords(kind, body, meta, { signal } = {}) {
  if (!Object.hasOwn(analyticKinds, kind)) fail(1, "未知图形");
  const title = treeFenceTitle(meta);
  if (!title) fail(1, kind + " 标题必须写在 fence 后");
  const source = kind === "structure" ? null : createDslSourceMap(body),
    lines = source ? splitDslBlockLines(body, kind, fail) : null,
    scanLines = () => lines ?? iterateDslBlockLines(body, kind, fail),
    parents = [],
    seen = new Set();
  const config = ["gantt", "intervals"].includes(kind) ? { unit: "ms" } : {};
  const reserved = new Set();
  // Reserve future author IDs before assigning anonymous edges. A second
  // cursor pass preserves that rule without retaining every source line.
  for (const line of scanLines()) {
    signal?.throwIfAborted();
    const id = nodePattern.exec(line.text)?.[2];
    if (id) reserved.add(id);
  }
  let nextStructureEdge = 1,
    sourceEnd = { line: 1, column: 1, offset: 0 };
  const fresh = (prefix) => {
    let i = kind === "structure" ? nextStructureEdge : 1;
    while (reserved.has(prefix + i) || seen.has(prefix + i)) i++;
    if (kind === "structure") nextStructureEdge = i + 1;
    return prefix + i;
  };
  let last = null,
    nodeCount = 0,
    edgeCount = 0,
    header = false;
  const flush = function* () {
    if (!header) {
      delete config.unitDeclared;
      yield { kind: "header", dialect: kind, title, config };
      header = true;
    }
    if (last) {
      const { kind, ordinal, node } = last;
      yield { kind, ordinal, [kind]: node };
      last = null;
    }
  };
  const add = (type, id, label, line, extra = {}) => {
    if (!idPattern.test(id) || seen.has(id)) fail(line.line, "图元 ID 非法或重复：" + id);
    seen.add(id);
    const n = {
      id,
      type,
      label: label.trim(),
      annotations: createDslAnnotations(),
      attributes: {},
      origin: source ? source.lineSpan(line.line - 1) : line.span,
      ...extra,
    };
    last = { node: n, indent: line.indent, kind: "node", ordinal: nodeCount++ };
    return n;
  };
  for (const line of scanLines()) {
    signal?.throwIfAborted();
    if (!source) sourceEnd = line.span.end;
    if (!line.text || line.text === "#" || line.text.startsWith("# ")) continue;
    let m;
    if ((m = /^@(\w+):\s*(.+)$/u.exec(line.text))) {
      if (!last || line.indent !== last.indent + 2) fail(line.line, "属性必须紧随图元并额外缩进两个空格");
      const [, name, value] = m;
      if (["note", "source"].includes(name))
        addDslAnnotation(last.node.annotations, name, value, line.line, kind);
      else {
        if (
          !attributesFor(kind, last.node.type || "edge").includes(name) ||
          Object.hasOwn(last.node.attributes, name)
        )
          fail(line.line, "属性不适用或重复：@" + name);
        last.node.attributes[name] = value;
      }
      continue;
    }
    if (line.indent === 0 && (m = /^([a-z-]+):\s*(.+)$/u.exec(line.text))) {
      const [, key, value] = m;
      if (!configuration[kind].includes(key)) fail(line.line, "配置不适用：" + key);
      if (nodeCount || edgeCount) fail(line.line, "配置必须在图元之前");
      if (Object.hasOwn(config, key) && !(key === "unit" && !config.unitDeclared))
        fail(line.line, "配置重复：" + key);
      config[key] = value;
      if (key === "unit") config.unitDeclared = true;
      last = null;
      continue;
    }
    // No later @attribute can belong to the previous declaration. Consume it
    // before parsing the next one, without keeping all raw graph records.
    if (last) yield* flush();
    if (
      line.indent === 0 &&
      (m = /^(channel\s+)?([A-Za-z_][\w.-]*)\s*(-->|<->|=>|->)\s*([A-Za-z_][\w.-]*)(?:\s*:\s*(.*))?$/u.exec(
        line.text,
      ))
    ) {
      if (
        !["structure", "eventmodel"].includes(kind) ||
        (kind === "eventmodel" && m[1]) ||
        (kind === "structure" && !m[1])
      )
        fail(line.line, "结构交互图用 channel，事件建模图直接声明通信边");
      const edge = {
        id: fresh("edge-"),
        source: m[2],
        arrow: m[3],
        target: m[4],
        label: m[5] || "",
        annotations: createDslAnnotations(),
        attributes: {},
        origin: source ? source.lineSpan(line.line - 1) : line.span,
      };
      seen.add(edge.id);
      last = { node: edge, indent: 0, kind: "edge", ordinal: edgeCount++ };
      continue;
    }
    if (kind === "quadrant" && (m = /^point\s+(\S+):\s*(.+?)\s*\[([^,]+),\s*([^\]]+)\]$/u.exec(line.text))) {
      if (line.indent) fail(line.line, "point 必须位于顶层");
      add("point", m[1], m[2], line, {
        x: decimal(m[3].trim(), line.line),
        y: decimal(m[4].trim(), line.line),
      });
      continue;
    }
    if (kind === "intervals" && line.indent === 2 && (m = /^(\S+)\.\.(\S+):\s*(.+)$/u.exec(line.text))) {
      const parent = parents[0];
      if (parent?.type !== "object") fail(line.line, "状态区间必须属于 object");
      add("interval", fresh(parent.id + "-interval-"), m[3], line, {
        parent: parent.id,
        startRaw: m[1],
        endRaw: m[2],
      });
      continue;
    }
    if ((m = nodePattern.exec(line.text))) {
      const [, type, id, label] = m,
        depth = line.indent / 2;
      if (!types[kind].includes(type)) fail(line.line, "图元类型不适用：" + type);
      if (!["fishbone", "structure"].includes(kind) && !(kind === "gantt" && type === "track") && depth)
        fail(line.line, "此图元必须位于顶层");
      const parent = parents[depth - 1];
      if (
        depth &&
        (!parent ||
          (kind === "structure" && parent.type !== "object") ||
          (kind === "gantt" && parent.type !== "track"))
      )
        fail(line.line, "缺少直接父对象或缩进跳级");
      const n = add(type, id, label, line, depth ? { parent: parent.id } : {});
      parents.length = depth;
      parents[depth] = { id: n.id, type: n.type };
      continue;
    }
    fail(line.line, "无法识别 " + kind + " 指令：" + line.text);
  }
  yield* flush();
  yield {
    kind: "end",
    nodes: nodeCount,
    edges: edgeCount,
    span: source?.span ?? { start: { line: 1, column: 1, offset: 0 }, end: sourceEnd },
  };
}

export function parseAnalyticDomain(kind, body, meta, options = {}) {
  const nodes = [],
    edges = [];
  let header, end;
  for (const record of parseAnalyticRecords(kind, body, meta, options)) {
    if (record.kind === "header") header = record;
    else if (record.kind === "node") nodes.push(record.node);
    else if (record.kind === "edge") edges.push(record.edge);
    else end = record;
  }
  const { title, config } = header;
  for (const [ordinal, n] of nodes.entries()) {
    const a = n.attributes,
      line = n.origin.start.line;
    if (kind === "gantt" && ["task", "milestone"].includes(n.type)) {
      if (a.start === undefined || (n.type === "task" && a.end === undefined))
        fail(line, "task 需要 @start / @end；milestone 需要 @start");
      n.start = time(a.start, config.unit, line);
      n.end = n.type === "milestone" ? n.start : time(a.end, config.unit, line);
      n.after = a.after ? a.after.split(",").map((v) => v.trim()) : [];
      if (a.budget !== undefined) n.budget = decimal(a.budget, line);
    }
    if (kind === "gantt" && n.type === "counter") {
      if (!a.samples) fail(line, "counter 需要 @samples: time=value, ...");
      n.samples = a.samples.split(",").map((pair) => {
        const parts = pair.trim().split("=");
        if (parts.length !== 2) fail(line, "计数样本须为 time=value");
        return { time: time(parts[0].trim(), config.unit, line), value: decimal(parts[1].trim(), line) };
      });
    }
    if (kind === "eventmodel") n.stage = a.stage === undefined ? ordinal : decimal(a.stage, line);
    if (kind === "intervals" && n.type === "interval") {
      n.start = time(n.startRaw, config.unit, line);
      n.end = time(n.endRaw, config.unit, line);
    }
    if (kind === "intervals" && n.type === "constraint") {
      if (a.at === undefined) fail(line, "constraint 需要 @at");
      n.at = time(a.at, config.unit, line);
      if (a.until !== undefined) n.until = time(a.until, config.unit, line);
    }
  }
  const item = (n) => ({
    ...n,
    label: compileAnnotatedText(n.label, { role: "prose" }),
    annotations: prepareAnnotationText(n.annotations, roles),
  });
  const prepare = (records) => {
    if (kind !== "structure") return records.map(item);
    // These are private parse records, not a published model. Normalize each
    // in place so the full raw graph and another spread copy do not coexist.
    for (const record of records) {
      record.label = compileAnnotatedText(record.label, { role: "prose" });
      record.annotations = prepareAnnotationText(record.annotations, roles);
    }
    return records;
  };
  return validateAnalyticIR(
    freezeDomainRecord({
      dialect: kind,
      version: 1,
      coordinateSpace: "dsl-body",
      title,
      span: end.span,
      config,
      nodes: prepare(nodes),
      edges: prepare(edges),
    }),
  );
}

export function validateAnalyticIR(model) {
  if (certified.has(model)) return model;
  if (
    !model ||
    !Object.hasOwn(analyticKinds, model.dialect) ||
    model.version !== 1 ||
    model.coordinateSpace !== "dsl-body" ||
    typeof model.title !== "string" ||
    !model.title.trim() ||
    !Array.isArray(model.nodes) ||
    !model.nodes.length ||
    !Array.isArray(model.edges) ||
    !model.config
  )
    throw Error("invalid analytic IR");
  const kind = model.dialect,
    reject = (n, message) => fail(n?.origin?.start.line || 1, message),
    ids = new Set();
  assertRelativeRange(model.span);
  if (!model.span) reject(null, "缺少作者范围");
  if (
    Object.entries(model.config).some(
      ([key, value]) => !configuration[kind].includes(key) || typeof value !== "string" || !value.trim(),
    )
  )
    reject(null, "配置字段无效");
  if (
    ["gantt", "intervals"].includes(kind) &&
    !["ms", "s", ...(kind === "gantt" ? ["date"] : [])].includes(model.config.unit)
  )
    reject(null, "unit 必须为 ms、s" + (kind === "gantt" ? " 或 date" : ""));
  if (kind === "quadrant" && (!model.config["x-axis"] || !model.config["y-axis"]))
    reject(null, "象限图必须声明 x-axis 和 y-axis");
  if (kind === "fishbone" && !model.config.effect) reject(null, "鱼骨图必须声明 effect");
  for (const group of [model.nodes, model.edges])
    for (const n of group) {
      if (!n || !idPattern.test(n.id) || ids.has(n.id)) reject(n, "图元 ID 非法或重复");
      ids.add(n.id);
      validateAnnotatedText(n.label);
      validateAnnotationText(n.annotations, roles);
      assertRelativeRange(n.origin);
      if (
        n.label.role !== "prose" ||
        !n.origin ||
        n.origin.start.offset < model.span.start.offset ||
        n.origin.end.offset > model.span.end.offset
      )
        reject(n, "图元文字或作者范围无效");
      if (
        !n.attributes ||
        Object.entries(n.attributes).some(
          ([key, value]) =>
            !attributesFor(kind, n.type || "edge").includes(key) ||
            typeof value !== "string" ||
            !value.trim(),
        )
      )
        reject(n, "属性不适用");
      if (
        (n.attributes.color && !validFigureColor(n.attributes.color)) ||
        (n.attributes.shape && !figureShapes.includes(n.attributes.shape))
      )
        reject(n, "形状或颜色无效");
    }
  const nodes = new Map(),
    structureParents = kind === "structure" ? new Set() : null,
    checkedParents = kind === "structure" ? new Set() : null;
  for (const n of model.nodes) {
    nodes.set(n.id, n);
    if (n.parent) structureParents?.add(n.parent);
  }
  for (const n of model.nodes) {
    if (!types[kind].includes(n.type) || !n.label.source.trim()) reject(n, "图元类型或名称无效");
    if (n.parent) {
      const parent = nodes.get(n.parent);
      if (
        !parent ||
        !{
          structure: parent.type === "object",
          fishbone: parent.type === "cause",
          gantt: n.type === "track" && parent.type === "track",
          intervals: n.type === "interval" && parent.type === "object",
        }[kind]
      )
        reject(n, "包含关系不适用");
      const seen = new Set([n.id]);
      let id = n.parent;
      while (id && !checkedParents?.has(id)) {
        if (seen.has(id)) reject(n, "包含关系存在环");
        seen.add(id);
        id = nodes.get(id)?.parent;
      }
      // A flat parent graph has one outgoing parent per node. Once a path
      // terminates without a cycle, later descendants can stop at that path.
      // This remains a semantic check for public IR, not a nesting limit.
      if (checkedParents) for (const id of seen) checkedParents.add(id);
    } else if (n.type === "interval") reject(n, "状态区间缺少所属对象");
    if (
      kind === "structure" &&
      n.attributes.shape &&
      n.attributes.shape !== "rect" &&
      structureParents.has(n.id)
    )
      reject(n, "包含子项的 object 使用矩形区域；形状可配置在叶子对象与成员上");
  }
  for (const e of model.edges)
    if (
      !["structure", "eventmodel"].includes(kind) ||
      e.type !== undefined ||
      !nodes.has(e.source) ||
      !nodes.has(e.target) ||
      !["->", "=>", "-->", "<->"].includes(e.arrow)
    )
      reject(e, "通信边端点或箭头无效");
  if (
    kind === "quadrant" &&
    model.nodes.some(
      (n) => ![n.x, n.y].every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1),
    )
  )
    reject(null, "象限坐标必须在 0..1");
  if (kind === "eventmodel")
    for (const n of model.nodes)
      if (
        !Number.isSafeInteger(n.stage) ||
        n.stage < 0 ||
        (n.attributes.stage !== undefined && n.stage !== decimal(n.attributes.stage, n.origin.start.line))
      )
        reject(n, "@stage 必须是非负整数");
  if (kind === "gantt") {
    const active = new Set(),
      done = new Set(),
      tasks = model.nodes.filter((n) => ["task", "milestone"].includes(n.type));
    if (!tasks.length) reject(null, "甘特图至少需要一个任务或里程碑");
    const visit = function* (n) {
      if (active.has(n.id)) reject(n, "任务依赖存在环");
      if (done.has(n.id)) return;
      active.add(n.id);
      const a = n.attributes,
        line = n.origin.start.line;
      numeric(n, "start", a.start, model.config.unit);
      numeric(n, "end", n.type === "milestone" ? a.start : a.end, model.config.unit);
      if (n.type === "task" ? n.start >= n.end : n.start !== n.end)
        reject(n, "任务必须有正持续时间；瞬时事件请使用 milestone");
      if (a.state && !["running", "waiting", "blocked", "io"].includes(a.state))
        reject(n, "状态须为 running、waiting、blocked 或 io");
      const after = a.after ? a.after.split(",").map((s) => s.trim()) : [];
      if (
        !Array.isArray(n.after) ||
        new Set(after).size !== after.length ||
        after.join("\0") !== n.after.join("\0")
      )
        reject(n, "依赖列表无效或重复");
      for (const id of n.after) {
        const p = nodes.get(id);
        if (!p || !["task", "milestone"].includes(p.type)) reject(n, "依赖引用未知任务：" + id);
        yield p;
        if (p.end > n.start) reject(n, "依赖任务尚未完成：" + id);
      }
      if (
        (a.budget !== undefined && (n.budget !== decimal(a.budget, line) || n.budget <= 0)) ||
        (a.budget === undefined && n.budget !== undefined)
      )
        reject(n, "预算须为正数");
      active.delete(n.id);
      done.add(n.id);
    };
    for (const task of tasks) {
      const pending = [visit(task)];
      while (pending.length) {
        const next = pending[pending.length - 1].next();
        if (next.done) pending.pop();
        else pending.push(visit(next.value));
      }
    }
    for (const n of model.nodes) {
      if (n.attributes.track && nodes.get(n.attributes.track)?.type !== "track")
        reject(n, "@track 引用了未知轨道");
      if (n.type === "counter") {
        const declared = n.attributes.samples?.split(",");
        if (
          !Array.isArray(n.samples) ||
          !declared ||
          n.samples.length !== declared.length ||
          !n.samples.length
        )
          reject(n, "counter 需要计数样本");
        n.samples.forEach((s, i) => {
          const pair = declared[i].trim().split("=");
          if (
            pair.length !== 2 ||
            s.time !== time(pair[0].trim(), model.config.unit, n.origin.start.line) ||
            s.value !== decimal(pair[1].trim(), n.origin.start.line) ||
            (i && s.time <= n.samples[i - 1].time)
          )
            reject(n, "样本时间必须严格递增，数值须为有限数");
        });
      }
    }
  }
  if (kind === "intervals") {
    if (!model.nodes.some((n) => n.type === "interval")) reject(null, "至少需要一个状态区间");
    for (const n of model.nodes) {
      if (n.type === "interval") {
        numeric(n, "start", n.startRaw, model.config.unit);
        numeric(n, "end", n.endRaw, model.config.unit);
        if (n.start >= n.end) reject(n, "状态区间必须有正持续时间");
      }
      if (n.type === "object") {
        const ss = model.nodes.filter((c) => c.parent === n.id).sort((a, b) => a.start - b.start);
        if (!ss.length) reject(n, "对象至少需要一个状态区间");
        if (ss.some((s, i) => i && s.start < ss[i - 1].end)) reject(n, "同一对象的状态区间重叠");
      }
      if (n.type === "constraint") {
        numeric(n, "at", n.attributes.at, model.config.unit);
        if (n.attributes.until !== undefined) {
          numeric(n, "until", n.attributes.until, model.config.unit);
          if (n.until <= n.at) reject(n, "时间窗口终点必须晚于起点");
        } else if (n.until !== undefined) reject(n, "窗口终点缺少作者声明");
        const { from, to } = n.attributes;
        if (
          !!from !== !!to ||
          (from && (nodes.get(from)?.type !== "object" || nodes.get(to)?.type !== "object" || from === to))
        )
          reject(n, "@from / @to 必须成对引用不同对象");
      }
    }
  }
  if (["gantt", "intervals"].includes(kind)) {
    let lo = Infinity,
      hi = -Infinity;
    const include = (value) => {
      if (value === undefined) return;
      lo = Math.min(lo, value);
      hi = Math.max(hi, value);
    };
    for (const node of model.nodes) {
      for (const value of [node.start, node.end, node.at, node.until]) include(value);
      if (node.samples) for (const sample of node.samples) include(sample.time);
    }
    if (!Number.isFinite(hi - lo) || (hi === lo && lo + 1 === lo)) reject(null, "时间范围超出可绘制精度");
    for (const n of model.nodes) {
      if (n.budget !== undefined && !Number.isFinite((n.end - n.start) / n.budget))
        reject(n, "持续时间与预算之比超出可表示范围");
      if (n.samples) {
        const bounds = figureCounterBounds(n.samples);
        if (!Number.isFinite(bounds.high - bounds.low)) reject(n, "计数范围超出可绘制精度");
      }
    }
  }
  if (isDeeplyFrozenRecord(model)) certified.add(model);
  return model;
}
