import { parseInline } from "../../dsl/syntax/dsl-syntax.mjs";
import { createDslSourceMap } from "../../dsl/syntax/dsl-model-source.mjs";
import {
  temporalAssert,
  validateTemporalSpan,
  validateTemporalItem,
} from "../time/temporal-model-validation.mjs";
import { participantRoles } from "../../../src/shared/dsl/dsl-participant.mjs";

const SWIMLANE_ID_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/u;

const SWIMLANE_LANE_RE = /^lane\s+([A-Za-z_][A-Za-z0-9_.-]*)(?:\s+\[role=([a-z]+)\])?\s*:\s*(.+)$/u;

function swimlaneError(line, message) {
  const error = new Error(`sequence 第 ${line} 行${message}`);
  error.dslLine = line;
  return error;
}

function strictSwimlaneTree(body, source) {
  const roots = [];
  const stack = [{ level: -1, children: roots }];
  const proses = [];
  const proseSpans = [];
  let proseStarted = false;
  for (const [index, raw] of body.split("\n").entries()) {
    const line = index + 1;
    if (!raw.trim()) continue;
    if (raw.includes("\t")) throw swimlaneError(line, "不允许 Tab；层级统一使用每级两个空格");
    const spaces = /^ */u.exec(raw)?.[0].length ?? 0;
    if (spaces % 2 !== 0) throw swimlaneError(line, `缩进为 ${spaces} 个空格；每级必须恰好两个空格`);
    const text = raw.trim();
    if (spaces === 0 && text.startsWith(">")) {
      proseStarted = true;
      const prose = text.slice(1).replace(/^\s/u, "");
      if (!prose) throw swimlaneError(line, "的块尾说明不能为空");
      proses.push(prose);
      proseSpans.push(source.lineSpan(index));
      continue;
    }
    if (proseStarted) throw swimlaneError(line, "出现在块尾说明之后；`>` 说明必须位于所有泳道事件之后");
    const level = spaces / 2;
    while (stack.length > 1 && stack.at(-1).level >= level) stack.pop();
    const parent = stack.at(-1);
    if (level > parent.level + 1)
      throw swimlaneError(line, `层级跳级：期望 ${parent.level + 1} 级，实际 ${level} 级`);
    const node = {
      text,
      line,
      level,
      span: source.lineSpan(index),
      children: [],
    };
    parent.children.push(node);
    stack.push(node);
  }
  return { roots, proses, proseSpans };
}

export function parseSwimlane(body, meta = "") {
  const title = String(meta).trim();
  if (!title) throw swimlaneError(1, "的 fence 标题必填；写作 ```sequence <标题>");
  const source = createDslSourceMap(body);
  const { roots, proses, proseSpans } = strictSwimlaneTree(body, source);
  const lanes = [];
  const laneIdx = new Map();
  let eventStarted = false;
  const eventRoots = [];

  for (const node of roots) {
    const lane = SWIMLANE_LANE_RE.exec(node.text);
    if (lane) {
      if (eventStarted)
        throw swimlaneError(node.line, "的 lane 声明位于事件之后；所有 lane 必须在块首集中声明");
      if (node.children.length)
        throw swimlaneError(node.line, "的 lane 声明不能直接包含缩进步骤；事件必须显式引用 lane id");
      if (laneIdx.has(lane[1])) throw swimlaneError(node.line, `的 lane id 重复：${lane[1]}`);
      if (lane[2] && !Object.hasOwn(participantRoles, lane[2]))
        throw swimlaneError(
          node.line,
          `的参与者角色未知：${lane[2]}；支持 ${Object.keys(participantRoles).join("、")}`,
        );
      laneIdx.set(lane[1], lanes.length);
      lanes.push({
        id: lane[1],
        name: parseInline(lane[3]),
        ...(lane[2] ? { role: lane[2] } : {}),
        line: node.line,
        span: node.span,
      });
      continue;
    }
    if (/^lane\b/u.test(node.text)) {
      throw swimlaneError(node.line, "的 lane 声明必须写为 `lane <id> [role=<角色>]: <显示名>`；角色可省略");
    }
    eventStarted = true;
    eventRoots.push(node);
  }

  if (lanes.length < 2) throw swimlaneError(1, `至少需要两个 lane 声明，当前为 ${lanes.length}`);
  const resolveLane = (id, line) => {
    if (!SWIMLANE_ID_RE.test(id)) throw swimlaneError(line, `的 lane id 非法：${id}`);
    if (!laneIdx.has(id)) throw swimlaneError(line, `引用了未声明的 lane：${id}`);
    return laneIdx.get(id);
  };
  let messageCount = 0;

  const parseEvents = (nodes, insideLoop = false) =>
    nodes.map((node) => {
      const position = { line: node.line, span: node.span };
      let lead = "";
      let text = node.text;
      const leadMatch = /^([!?])\s+(.+)$/u.exec(text);
      if (leadMatch) {
        lead = `${leadMatch[1]} `;
        text = leadMatch[2];
      }
      const noChildren = () => {
        if (node.children.length) throw swimlaneError(node.line, "的普通事件不能包含缩进子行");
      };
      let match;
      if ((match = /^(loop|when)\s*:\s*(.+)$/u.exec(text))) {
        if (!node.children.length)
          throw swimlaneError(node.line, "的 loop 必须包含至少一条缩进事件和末尾 exit");
        const exitNode = node.children.at(-1);
        const exitMatch = /^exit\s*:\s*(.+)$/u.exec(exitNode.text);
        if (!exitMatch) throw swimlaneError(exitNode.line, "必须是 loop 的末尾 `exit: <退出条件>`");
        if (exitNode.children.length) throw swimlaneError(exitNode.line, "的 exit 不能包含子行");
        const children = node.children.slice(0, -1);
        if (!children.length) throw swimlaneError(node.line, "的 loop 在 exit 前没有事件");
        return {
          ...position,
          kind: "loop",
          mode: match[1],
          title: parseInline(lead + match[2]),
          exit: parseInline(exitMatch[1]),
          exitSpan: exitNode.span,
          events: parseEvents(children, true),
        };
      }
      if (/^exit\s*:/u.test(text))
        throw swimlaneError(
          node.line,
          insideLoop ? "的 exit 只能作为所属 loop 的最后一行" : "的 exit 没有所属 loop",
        );
      noChildren();
      if ((match = /^phase\s*:\s*(.+)$/u.exec(text)))
        return {
          ...position,
          kind: "phase",
          title: parseInline(lead + match[1]),
        };
      if ((match = /^gap\s*:\s*(.*)$/u.exec(text)))
        return {
          ...position,
          kind: "gap",
          label: parseInline(lead + match[1]),
        };
      if ((match = /^across\s*:\s*(.+)$/u.exec(text)))
        return {
          ...position,
          kind: "prose",
          label: parseInline(lead + match[1]),
        };
      if ((match = /^note\s+([^\s:]+)\s*:\s*(.+)$/u.exec(text))) {
        return {
          ...position,
          kind: "note",
          lane: resolveLane(match[1], node.line),
          item: parseInline(lead + match[2]),
        };
      }
      if ((match = /^state\s+([^\s:]+)\s*:\s*(.+)$/u.exec(text))) {
        return {
          ...position,
          kind: "state",
          lane: resolveLane(match[1], node.line),
          item: parseInline(lead + match[2]),
        };
      }
      if ((match = /^([^\s:]+)\s*(-->|=>|->)\s*([^\s:]+)\s*:\s*(.+)$/u.exec(text))) {
        const src = resolveLane(match[1], node.line);
        const dst = resolveLane(match[3], node.line);
        if (src === dst)
          throw swimlaneError(node.line, "的消息两端相同；本泳道行为应写为 `<lane-id>: <动作>`");
        messageCount++;
        return {
          ...position,
          kind: "msg",
          src,
          dst,
          arrow: match[2],
          item: parseInline(lead + match[4]),
        };
      }
      if ((match = /^([^\s:]+)\s*:\s*(.+)$/u.exec(text))) {
        return {
          ...position,
          kind: "step",
          lane: resolveLane(match[1], node.line),
          item: parseInline(lead + match[2]),
        };
      }
      if (/^(?:title\s*:|=\s|\.\.\.|end\b)/u.test(text)) {
        throw swimlaneError(
          node.line,
          "使用了已退役的 swimlane 指令；请使用 fence 标题、phase:、gap:、loop:/exit:",
        );
      }
      throw swimlaneError(node.line, `无法识别：${node.text}`);
    });

  const events = parseEvents(eventRoots);
  if (!events.length) throw swimlaneError(1, "没有任何时序事件");
  if (!messageCount) {
    throw swimlaneError(1, "没有跨 lane 消息；独立参与者历史应使用多轨 timeline，单链路应使用 chain");
  }
  return validateSwimlaneModel({
    kind: "sequence",
    lanes,
    events,
    proses,
    proseSpans,
    title,
    span: source.span,
  });
}

/** Validate lane ownership and temporal structure without allocating Web output. */
export function validateSwimlaneModel(model) {
  return validateSwimlaneStructure(model);
}

/** Source containment and lane ownership are shared across text encodings. */
export function validateSwimlaneStructure(model, validateItem = validateTemporalItem) {
  const fail = (ok, message, line) => temporalAssert(ok, "sequence", message, line);
  fail(
    model?.kind === "sequence" && typeof model.title === "string" && model.title.trim(),
    "模型种类或标题无效",
    1,
  );
  validateTemporalSpan(model.span, null, "sequence");
  fail(
    Array.isArray(model.lanes) &&
      model.lanes.length >= 2 &&
      Array.isArray(model.events) &&
      model.events.length > 0 &&
      Array.isArray(model.proses) &&
      model.proses.every((text) => typeof text === "string") &&
      Array.isArray(model.proseSpans) &&
      model.proseSpans.length === model.proses.length,
    "泳道、事件或尾注缺失",
    1,
  );
  const seen = new Set();
  const location = (entry) => {
    fail(entry && !seen.has(entry), "事件循环或重复归属", entry?.line);
    seen.add(entry);
    fail(entry && Number.isSafeInteger(entry.line) && entry.line > 0, "事件行号无效", 1);
    validateTemporalSpan(entry.span, model.span, "sequence");
    fail(entry.line === entry.span.start.line, "行号与源码范围不一致", entry.line);
  };
  const ids = new Set();
  for (const lane of model.lanes) {
    location(lane);
    fail(
      typeof lane.id === "string" && SWIMLANE_ID_RE.test(lane.id) && !ids.has(lane.id),
      "lane id 非法或重复",
      lane.line,
    );
    ids.add(lane.id);
    fail(lane.role === undefined || Object.hasOwn(participantRoles, lane.role), "参与者角色无效", lane.line);
    validateItem(lane.name, "sequence", lane.line, "lane");
  }
  const laneRef = (index, line) =>
    fail(Number.isInteger(index) && index >= 0 && index < model.lanes.length, "引用了未声明的 lane", line);
  let messages = 0;
  const walk = (events) => {
    fail(Array.isArray(events) && events.length > 0, "事件列表不能为空", 1);
    for (const event of events) {
      location(event);
      if (event.kind === "loop") {
        fail(["loop", "when"].includes(event.mode), "循环模式无效", event.line);
        validateItem(event.title, "sequence", event.line, "structural");
        validateItem(event.exit, "sequence", event.line, "structural");
        validateTemporalSpan(event.exitSpan, model.span, "sequence");
        fail(event.exitSpan.start.line > event.line, "exit 必须位于所属循环之后", event.line);
        walk(event.events);
        fail(
          event.events.every(
            (child) =>
              child.line > event.line &&
              (child.exitSpan?.end.line ?? child.span.end.line) < event.exitSpan.start.line,
          ),
          "循环事件必须位于循环与 exit 之间",
          event.line,
        );
      } else if (["phase", "gap", "prose"].includes(event.kind)) {
        validateItem(
          event.kind === "phase" ? event.title : event.label,
          "sequence",
          event.line,
          "structural",
        );
      } else if (["note", "state", "step"].includes(event.kind)) {
        laneRef(event.lane, event.line);
        validateItem(event.item, "sequence", event.line, event.kind);
      } else if (event.kind === "msg") {
        laneRef(event.src, event.line);
        laneRef(event.dst, event.line);
        fail(
          event.src !== event.dst && ["->", "=>", "-->"].includes(event.arrow),
          "消息端点或箭头无效",
          event.line,
        );
        validateItem(event.item, "sequence", event.line, event.kind);
        messages++;
      } else fail(false, "未知时序事件", event.line);
    }
  };
  walk(model.events);
  fail(messages > 0, "没有跨 lane 消息", 1);
  for (const span of model.proseSpans) validateTemporalSpan(span, model.span, "sequence");
  return model;
}
