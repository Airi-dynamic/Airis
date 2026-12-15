import { parseInline, indentLevel } from "../../dsl/syntax/dsl-syntax.mjs";
import { dslSourceLines } from "../../dsl/syntax/dsl-source-lines.mjs";
import { temporalAssert, validateTemporalSpan, validateTemporalItem } from "./temporal-model-validation.mjs";
import { mapTimelineDetails } from "./timeline-details.mjs";

const TL_LANE_ID = String.raw`[A-Za-z_][A-Za-z0-9_.-]*`;

const TL_LANE_RE = new RegExp(`^lane\\s+(${TL_LANE_ID})\\s*:\\s*(.+)$`, "u");

const TL_LANE_EVENT_RE = new RegExp(`^(\\S+)\\s+\\[([^\\]]+)\\]\\s*:\\s*(.+)$`, "u");

const TL_LANE_ID_RE = new RegExp(`^${TL_LANE_ID}$`, "u");

function splitTimelineMoment(text) {
  const match = /^(\S+?)[：:]\s+(.+)$/u.exec(text);
  if (!match) {
    throw new Error(`单列 timeline 事件必须写成 \`T0: 事件\`，收到: ${text}`);
  }
  return { label: match[1], rest: match[2].trim() };
}

function validateTimelineSource(body, meta) {
  if (!meta.trim()) throw new Error("chronology 标题必填，写在 fence 的 info string 中");
  let nonempty = false,
    multi = false,
    span;
  for (const line of dslSourceLines(body)) {
    nonempty ||= Boolean(line.raw.trim());
    multi ||= /^lane\s+/u.test(line.raw);
    span = { start: { line: 1, column: 1, offset: 0 }, end: line.span.end };
  }
  if (!nonempty) throw new Error("chronology 至少需要一个事件");
  for (const { raw, line } of dslSourceLines(body)) {
    if (!raw.trim()) continue;
    const lead = /^[\t ]*/u.exec(raw)?.[0] ?? "";
    if (lead.includes("\t")) throw new Error(`chronology 第 ${line} 行不能使用 Tab 缩进`);
    if (lead.length % 2 !== 0) throw new Error(`chronology 第 ${line} 行必须按每级两个空格缩进`);
    if (lead.length) continue;
    const text = raw.trim();
    if (/^(?:title|event)\s*:/u.test(text)) {
      throw new Error("chronology 不支持 title:/event: 指令；标题应写在 fence 后，事件应写成 `T0: 正文`");
    }
    if (/^(?:lane\s+|[=?>]\s+)/u.test(text)) continue;
    const event = text.replace(/^!\s+/u, "");
    if (multi) {
      if (!TL_LANE_EVENT_RE.test(event)) {
        throw new Error(`chronology 第 ${line} 行的多轨事件必须写成 \`T0 [lane]: 事件\``);
      }
    } else if (!/^\S+?[：:]\s+.+$/u.test(event)) {
      throw new Error(`chronology 第 ${line} 行的事件必须写成 \`T0: 事件\``);
    }
  }
  return span;
}

/** The same indentation grammar as parseIndentTree, with source coordinates
 * attached at the cursor. Completed roots can leave before the next is read. */
function* timelineRoots(body, signal) {
  const stack = [];
  let root = null;
  for (const { raw, line, span } of dslSourceLines(body)) {
    signal?.throwIfAborted();
    const trimmed = raw.trim();
    if (!trimmed || trimmed === ">") continue;
    const level = indentLevel(raw),
      node = { line: trimmed, sourceLine: line, span, children: [] };
    while (stack.length && stack.at(-1).level >= level) stack.pop();
    if (stack.length) stack.at(-1).node.children.push(node);
    else {
      if (root) yield root;
      root = node;
    }
    stack.push({ level, node });
  }
  if (root) yield root;
}

function parseTimelineLanes(roots) {
  if (!roots.some((node) => node.line.startsWith("lane "))) return null;
  const lanes = [];
  const seen = new Set();
  let metEvent = false;
  for (const node of roots) {
    const match = TL_LANE_RE.exec(node.line);
    if (!match) {
      metEvent = true;
      continue;
    }
    if (metEvent)
      throw Object.assign(new Error("chronology 的 lane 声明必须全部位于事件之前"), {
        dslLine: node.sourceLine,
      });
    if (node.children.length)
      throw Object.assign(new Error(`chronology 的 lane ${match[1]} 不能包含缩进子行`), {
        dslLine: node.sourceLine,
      });
    if (match[1].includes(".."))
      throw Object.assign(new Error(`chronology 的 lane id 不能包含范围分隔符 ..: ${match[1]}`), {
        dslLine: node.sourceLine,
      });
    if (seen.has(match[1]))
      throw Object.assign(new Error(`chronology 的 lane id 重复: ${match[1]}`), {
        dslLine: node.sourceLine,
      });
    seen.add(match[1]);
    lanes.push({ id: match[1], label: match[2].trim() });
  }
  if (lanes.length < 2)
    throw Object.assign(new Error("多列 timeline 至少需要两个 lane 声明"), {
      dslLine: 1,
    });
  return lanes;
}

function parseTimelineLaneRows(roots, lanes, { laneIndex, requireEvent = true } = {}) {
  laneIndex ??= new Map(lanes.map((lane, index) => [lane.id, index]));
  const rows = [];
  for (const node of roots) {
    if (TL_LANE_RE.test(node.line)) continue;
    let line = node.line;
    const position = { line: node.sourceLine, span: node.span };
    const children = parseDetails(node.children);
    if (line.startsWith("= ")) {
      rows.push({
        ...position,
        type: "phase",
        it: parseInline(line.slice(2).trim()),
        children,
      });
      continue;
    }
    if (line.startsWith("> ") || line.startsWith("? ")) {
      rows.push({
        ...position,
        type: "global",
        it: parseInline(line),
        children,
      });
      continue;
    }
    let hot = false;
    if (line.startsWith("! ")) {
      hot = true;
      line = line.slice(2).trim();
    }
    const match = TL_LANE_EVENT_RE.exec(line);
    if (!match) {
      throw Object.assign(
        new Error(`多列 timeline 事件必须写成 T0 [lane] 或 T0 [from..to]: 文本，收到: ${node.line}`),
        { dslLine: node.sourceLine },
      );
    }
    const range = match[2].split("..");
    if (range.length > 2 || range.some((id) => !TL_LANE_ID_RE.test(id))) {
      throw Object.assign(new Error(`chronology 的轨道引用必须是 [lane] 或 [from..to]: ${match[2]}`), {
        dslLine: node.sourceLine,
      });
    }
    const from = range[0];
    const to = range[1] ?? from;
    const start = laneIndex.get(from);
    const end = laneIndex.get(to);
    if (start === undefined)
      throw Object.assign(new Error(`chronology 事件引用了未知 lane: ${from}`), {
        dslLine: node.sourceLine,
      });
    if (end === undefined)
      throw Object.assign(new Error(`chronology 事件引用了未知 lane: ${to}`), {
        dslLine: node.sourceLine,
      });
    if (end < start)
      throw Object.assign(new Error(`chronology 跨轨范围必须按 lane 声明顺序书写: ${from}..${to}`), {
        dslLine: node.sourceLine,
      });
    const it = parseInline(`${hot ? "! " : ""}${match[3]}`);
    rows.push({
      ...position,
      type: "event",
      label: match[1],
      start,
      laneSpan: end - start + 1,
      from,
      to,
      it,
      children,
    });
  }
  if (requireEvent && !rows.some((row) => row.type === "event"))
    throw Object.assign(new Error("多列 timeline 至少需要一个轨道事件"), {
      dslLine: 1,
    });

  return rows;
}

function parseDetails(nodes) {
  return mapTimelineDetails(nodes, (node) => ({
    item: parseInline(node.line),
    children: [],
    line: node.sourceLine,
    span: node.span,
  }));
}

function parseTimelineSingleRow(node) {
  const position = { line: node.sourceLine, span: node.span },
    children = parseDetails(node.children);
  let text = node.line;
  if (text.startsWith("= "))
    return { ...position, type: "phase", it: parseInline(text.slice(2).trim()), children };
  if (text.startsWith("? ") || text.startsWith("> "))
    return { ...position, type: text.startsWith("? ") ? "branch" : "prose", it: parseInline(text), children };
  const hot = text.startsWith("! ");
  if (hot) text = text.slice(2).trim();
  const moment = splitTimelineMoment(text);
  return {
    ...position,
    type: "event",
    label: moment.label,
    it: parseInline(`${hot ? "! " : ""}${moment.rest}`),
    children,
  };
}

/** A leaf prose run becomes tail text only at EOF. Intermediate runs use the
 * very same inline grammar as ordinary top-level prose in either mode. */
export function parseTimelineProseRow(text, span, mode) {
  return {
    line: span.start.line,
    span,
    type: mode === "multi" ? "global" : "prose",
    it: parseInline("> " + text),
    children: [],
  };
}

/** Produce finalized chronological roots instead of a whole indent tree and
 * a second source-position table. Lanes precede rows; leaf prose records stay
 * provisional until another row arrives or the producer reaches its end.
 * A single root's details and a wide lane set still need domain ranges. */
export function* parseTimelineRecords(body, meta = "", { signal } = {}) {
  try {
    const span = validateTimelineSource(body, meta),
      declarations = [];
    let header = null,
      laneIndex,
      event = false;
    const begin = () => {
      const parsed = parseTimelineLanes(declarations),
        lanes =
          parsed?.map((lane, index) => ({
            ...lane,
            item: parseInline(lane.label),
            line: declarations[index].sourceLine,
            span: declarations[index].span,
          })) ?? [];
      laneIndex = new Map(lanes.map((lane, index) => [lane.id, index]));
      return { kind: "header", title: meta, mode: parsed ? "multi" : "single", lanes };
    };
    for (const node of timelineRoots(body, signal)) {
      if (node.line.startsWith("lane ")) {
        if (header)
          throw Object.assign(new Error("chronology 的 lane 声明必须全部位于事件之前"), {
            dslLine: node.sourceLine,
          });
        declarations.push(node);
        continue;
      }
      if (!header) {
        header = begin();
        yield header;
      }
      if (node.line.startsWith("> ") && !node.children.length) {
        // Trailing prose is plain author text, not a DSL operation. Do not
        // parse its control markers until a later row makes it ordinary prose.
        yield { kind: "prose", text: node.line.slice(2), span: node.span };
        continue;
      }
      const row =
        header.mode === "multi"
          ? parseTimelineLaneRows([node], header.lanes, { laneIndex, requireEvent: false })[0]
          : parseTimelineSingleRow(node);
      event ||= row.type === "event";
      yield { kind: "row", row };
    }
    if (!header) {
      header = begin();
      yield header;
    }
    if (header.mode === "multi" && !event)
      throw Object.assign(new Error("多列 timeline 至少需要一个轨道事件"), { dslLine: 1 });
    signal?.throwIfAborted();
    yield { kind: "end", span };
  } catch (error) {
    error.dslLine ??= Number(/第 (\d+) 行/u.exec(error.message)?.[1] ?? 1);
    throw error;
  }
}

/** Check serialized models before lowering; no source parse or HTML allocation. */
export function validateTimelineModel(model) {
  return validateTimelineStructure(model);
}

/** Topology, references and relative positions are independent of text encoding. */
export function validateTimelineStructure(model, validateItem = validateTemporalItem) {
  const fail = (ok, message, line = 1) => temporalAssert(ok, "chronology", message, line);
  fail(
    model?.kind === "chronology" &&
      ["single", "multi"].includes(model.mode) &&
      typeof model.title === "string" &&
      model.title.trim(),
    "模型种类、模式或标题无效",
  );
  validateTemporalSpan(model.span, null, "chronology");
  fail(
    Array.isArray(model.lanes) &&
      Array.isArray(model.rows) &&
      Array.isArray(model.tail) &&
      model.tail.every((text) => typeof text === "string") &&
      Array.isArray(model.proseSpans) &&
      model.proseSpans.length === model.tail.length,
    "轨道、事件或尾注无效",
  );
  const seen = new Set();
  const location = (entry) => {
    fail(entry && !seen.has(entry), "事件循环或重复归属");
    seen.add(entry);
    fail(entry && Number.isSafeInteger(entry.line) && entry.line > 0, "行号无效");
    const span = entry.span;
    validateTemporalSpan(span, model.span, "chronology");
    fail(entry.line === span.start.line, "行号与源码范围不一致", entry.line);
  };
  const ids = new Set();
  for (const lane of model.lanes) {
    location(lane);
    fail(
      typeof lane.id === "string" &&
        TL_LANE_ID_RE.test(lane.id) &&
        !lane.id.includes("..") &&
        !ids.has(lane.id) &&
        typeof lane.label === "string" &&
        lane.label.trim(),
      "lane id 或标签无效",
      lane.line,
    );
    ids.add(lane.id);
    validateItem(lane.item, "chronology", lane.line, "lane");
  }
  fail(model.mode === "multi" ? model.lanes.length >= 2 : model.lanes.length === 0, "模式与轨道数不一致");
  const details = (children, parent) => {
    fail(Array.isArray(children), "事件子项无效", parent.line);
    const pending = [{ children, parent, index: 0 }];
    while (pending.length) {
      const current = pending.at(-1);
      if (current.index === current.children.length) {
        pending.pop();
        continue;
      }
      const child = current.children[current.index++];
      location(child);
      fail(child.line > current.parent.line, "子项必须位于所属事件之后", child.line);
      validateItem(child.item, "chronology", child.line, "detail");
      fail(Array.isArray(child.children), "事件子项无效", child.line);
      if (child.children.length) pending.push({ children: child.children, parent: child, index: 0 });
    }
  };
  for (const row of model.rows) {
    location(row);
    fail(
      (model.mode === "multi"
        ? ["event", "phase", "global"]
        : ["event", "phase", "branch", "prose"]
      ).includes(row.type),
      "未知事件类型",
      row.line,
    );
    validateItem(row.it, "chronology", row.line, row.type);
    details(row.children, row);
    if (row.type === "event") {
      fail(typeof row.label === "string" && row.label.trim(), "事件时刻标签无效", row.line);
      if (model.mode === "multi") {
        fail(
          Number.isInteger(row.start) &&
            Number.isInteger(row.laneSpan) &&
            row.start >= 0 &&
            row.laneSpan >= 1 &&
            row.start + row.laneSpan <= model.lanes.length &&
            model.lanes[row.start]?.id === row.from &&
            model.lanes[row.start + row.laneSpan - 1]?.id === row.to,
          "事件引用的轨道范围无效",
          row.line,
        );
      }
    }
  }
  if (model.mode === "multi")
    fail(
      model.rows.some((row) => row.type === "event"),
      "多轨时间轴缺少事件",
    );
  for (const span of model.proseSpans) validateTemporalSpan(span, model.span, "chronology");
  return model;
}
