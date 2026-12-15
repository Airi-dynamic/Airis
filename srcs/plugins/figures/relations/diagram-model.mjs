import { figureShapes, validFigureColor } from "../metrics/analytic-domain.mjs";
/** diagram syntax and domain invariants; no presentation dependencies. */
import {
  createDslAnnotations,
  parseDslSource,
  splitDslBlockLines,
} from "../../dsl/syntax/dsl-annotation-model.mjs";
import { createDslSourceMap } from "../../dsl/syntax/dsl-model-source.mjs";
import { validateAnnotations } from "../../domain/domain-model-validation.mjs";

export const PROFILE_LABELS = {
  statechart: "状态机",
  topology: "拓扑图",
};

const EDGE_KINDS = {
  "->": "normal",
  "=>": "emphasis",
  "-->": "weak",
  "<->": "bidirectional",
};

const ID_SOURCE = String.raw`[A-Za-z_][A-Za-z0-9_.-]*`;

const ID_RE = new RegExp(`^${ID_SOURCE}$`, "u");

const EDGE_RE = new RegExp(
  `^(!\\s+)?(${ID_SOURCE})\\s*(<->|-->|=>|->)\\s*(${ID_SOURCE})(?:\\s*:\\s*(.*))?$`,
  "du",
);

export class DiagramSyntaxError extends Error {
  constructor(message, dslLine = 1) {
    super(message);
    this.name = "DiagramSyntaxError";
    this.dslLine = dslLine;
  }
}

function fail(line, message) {
  throw new DiagramSyntaxError(message, line);
}

function parseProfile(meta) {
  const tokens = String(meta ?? "")
    .trim()
    .split(/\s+/u)
    .filter(Boolean);
  if (tokens.length !== 1 || !PROFILE_LABELS[tokens[0]]) {
    throw new DiagramSyntaxError(
      "diagram fence 必须且只能指定一个 profile: statechart 或 topology；所有权关系使用独立的 ownership fence",
      1,
    );
  }
  return tokens[0];
}

function createAttributes() {
  return createDslAnnotations();
}

function addAttribute(subject, key, value, line) {
  if (!value) fail(line, `@${key}: 的值不能为空`);
  const common = new Set(["source", "note"]);
  const allowed = new Set(common);
  if (subject.owner === "state-edge") {
    allowed.add("guard");
    allowed.add("effect");
  }
  if (subject.owner === "topology-node") {
    allowed.add("port");
    allowed.add("shape");
  }
  if (subject.owner.startsWith("topology")) allowed.add("color");
  if (!allowed.has(key)) fail(line, `${subject.owner} 不支持 @${key}: 属性`);

  if (key === "source") {
    let source;
    try {
      source = parseDslSource(value, line, "diagram");
    } catch (error) {
      fail(line, error instanceof Error ? error.message : String(error));
    }
    if (subject.attributes.sources.some((item) => item.location === source.location)) {
      fail(line, `@source: 重复声明了 ${source.location}`);
    }
    subject.attributes.sources.push(source);
    return;
  }
  if (key === "note") {
    if (/(?:^|[\s(（[【])@(?:[^\s@)）\]】,，;；]*[/.:])?L?\d/u.test(value)) {
      fail(line, "源码位置必须使用独立的 @source:，不能嵌入 @note:");
    }
  }
  if (Object.hasOwn(subject.attributes, key)) fail(line, `@${key}: 不能重复声明`);
  if (key === "port") {
    if (!/^\d{1,5}$/u.test(value) || Number(value) < 1 || Number(value) > 65535) {
      fail(line, `@port: 必须是 1..65535 的十进制端口，收到 "${value}"`);
    }
  }
  if (key === "color" && !validFigureColor(value)) fail(line, "颜色须为主题角色名或 #RRGGBB");
  if (key === "shape" && !figureShapes.includes(value)) fail(line, "未知图形形状");
  subject.attributes[key] = value;
}

function parseDirective(line, state) {
  let match;
  if ((match = /^title:\s*(.*)$/du.exec(line.text))) {
    if (line.indent !== 0) fail(line.line, "title: 必须位于块顶层");
    if (!match[1].trim()) fail(line.line, "title: 不能为空");
    if (state.title) fail(line.line, "title: 只能声明一次");
    if (state.started) fail(line.line, "title: 必须出现在第一个图元素之前");
    state.title = match[1].trim();
    return true;
  }
  if ((match = /^direction:\s*(.*)$/u.exec(line.text))) {
    if (line.indent !== 0) fail(line.line, "direction: 必须位于块顶层");
    if (state.directionDeclared) fail(line.line, "direction: 只能声明一次");
    if (state.started) fail(line.line, "direction: 必须出现在第一个图元素之前");
    const direction = match[1].trim();
    if (!new Set(["down", "right"]).has(direction)) {
      fail(line.line, `direction: 只接受 down 或 right，收到 "${direction}"`);
    }
    state.direction = direction;
    state.directionDeclared = true;
    return true;
  }
  return false;
}

function parseEdge(line, index, owner = "edge") {
  const match = EDGE_RE.exec(line.text);
  if (!match) return null;

  if (line.indent !== 0) fail(line.line, "显式边必须位于块顶层");
  return {
    id: `e${index + 1}`,
    source: match[2],
    target: match[4],
    arrow: match[3],
    kind: EDGE_KINDS[match[3]],
    label: (match[5] ?? "").trim(),
    hot: Boolean(match[1]),
    attributes: createAttributes(),
    owner,
    line: line.line,
  };
}

function registerId(ids, id, kind, line) {
  if (!ID_RE.test(id)) fail(line, `非法 ID "${id}"`);
  if (ids.has(id)) fail(line, `ID "${id}" 重复声明`);
  ids.set(id, { kind, line });
}

function parseStatechart(lines, state) {
  const ids = new Map();
  const nodes = [];
  const edges = [];
  let lastSubject = null;

  for (const line of lines) {
    if (!line.text || line.text === "#" || line.text.startsWith("# ")) continue;
    if (parseDirective(line, state)) {
      lastSubject = null;
      continue;
    }
    const attribute = /^@(\w+):\s*(.*)$/du.exec(line.text);
    if (attribute) {
      if (!lastSubject || line.indent !== lastSubject.indent + 2) {
        fail(line.line, "属性必须以两个空格缩进并紧随所属节点或边");
      }
      addAttribute(lastSubject.value, attribute[1], attribute[2].trim(), line.line);

      continue;
    }

    let match;
    if ((match = /^(!\s+)?state\s+([^\s:]+)\s*:\s*(.*)$/du.exec(line.text))) {
      if (line.indent !== 0) fail(line.line, "state 必须位于块顶层");
      const id = match[2];
      if (id === "start" || id === "end") fail(line.line, `"${id}" 是保留的状态机伪节点`);
      if (!match[3].trim()) fail(line.line, `state ${id}: 缺少显示文本`);
      registerId(ids, id, "state", line.line);
      const node = {
        id,
        label: match[3].trim(),
        kind: "state",
        hot: Boolean(match[1]),
        attributes: createAttributes(),
        owner: "state-node",
        order: nodes.length,
        line: line.line,
      };
      nodes.push(node);
      state.started = true;
      lastSubject = { indent: line.indent, value: node };
      continue;
    }

    const edge = parseEdge(line, edges.length, "state-edge");
    if (edge) {
      if (edge.target === "start") fail(line.line, "start 只能作为边的起点");
      if (edge.source === "end") fail(line.line, "end 只能作为边的终点");
      edges.push(edge);
      state.started = true;
      lastSubject = { indent: line.indent, value: edge };
      continue;
    }
    fail(line.line, `无法识别 statechart 指令: ${line.text}`);
  }

  if (!nodes.length) fail(1, "statechart 至少需要一个 state");
  if (!edges.length) fail(1, "statechart 至少需要一条状态迁移边；纯条件对照应使用 matrix");
  for (const edge of edges) {
    for (const id of [edge.source, edge.target]) {
      if (id !== "start" && id !== "end" && !ids.has(id)) {
        fail(edge.line, `边引用了未声明的状态 "${id}"`);
      }
    }
  }
  if (edges.some((edge) => edge.source === "start")) {
    nodes.unshift({
      id: "start",
      label: "",
      kind: "start",
      pseudo: true,
      attributes: createAttributes(),
      order: -1,
    });
  }
  if (edges.some((edge) => edge.target === "end")) {
    nodes.push({
      id: "end",
      label: "",
      kind: "end",
      pseudo: true,
      attributes: createAttributes(),
      order: nodes.length,
    });
  }
  return { nodes, groups: [], edges };
}

function parseTopology(lines, state) {
  const ids = new Map();
  const nodes = [];
  const groups = [];
  const edges = [];
  let currentGroup = null;
  let lastSubject = null;

  for (const line of lines) {
    if (!line.text || line.text === "#" || line.text.startsWith("# ")) continue;
    if (parseDirective(line, state)) {
      currentGroup = null;
      lastSubject = null;
      continue;
    }
    const attribute = /^@(\w+):\s*(.*)$/du.exec(line.text);
    if (attribute) {
      if (!lastSubject || line.indent !== lastSubject.indent + 2) {
        fail(line.line, "属性必须以两个空格缩进并紧随所属节点或边");
      }
      addAttribute(lastSubject.value, attribute[1], attribute[2].trim(), line.line);

      continue;
    }
    if (line.text.startsWith("- ")) {
      if (
        !lastSubject ||
        lastSubject.value.owner !== "topology-node" ||
        line.indent !== lastSubject.indent + 2
      ) {
        fail(line.line, "职责行必须以两个空格缩进并紧随 topology node");
      }
      const detail = line.text.slice(2).trim();

      if (!detail) fail(line.line, "职责行不能为空");
      lastSubject.value.details.push(detail);
      continue;
    }

    let match;
    if ((match = /^group\s+([^\s:]+)\s*:\s*(.*)$/du.exec(line.text))) {
      if (line.indent !== 0) fail(line.line, "group 必须位于块顶层，不支持嵌套 group");
      if (!match[2].trim()) fail(line.line, `group ${match[1]}: 缺少显示文本`);
      registerId(ids, match[1], "group", line.line);
      currentGroup = {
        id: match[1],
        label: match[2].trim(),
        order: groups.length,
        nodeIds: [],
        owner: "topology-group",
        attributes: createAttributes(),
        line: line.line,
      };
      groups.push(currentGroup);
      state.started = true;
      lastSubject = { indent: 0, value: currentGroup };
      continue;
    }
    if ((match = /^(!\s+)?node\s+([^\s:]+)\s*:\s*(.*)$/du.exec(line.text))) {
      if (line.indent === 0) currentGroup = null;
      else if (line.indent !== 2 || !currentGroup) {
        fail(line.line, "group 成员必须缩进两个空格；未归组 node 必须位于块顶层");
      }
      if (!match[3].trim()) fail(line.line, `node ${match[2]}: 缺少显示文本`);
      registerId(ids, match[2], "node", line.line);
      const node = {
        id: match[2],
        label: match[3].trim(),
        kind: "component",
        groupId: currentGroup?.id ?? null,
        hot: Boolean(match[1]),
        details: [],
        attributes: createAttributes(),
        owner: "topology-node",
        order: nodes.length,
        line: line.line,
      };
      nodes.push(node);
      currentGroup?.nodeIds.push(node.id);
      state.started = true;
      lastSubject = { indent: line.indent, value: node };
      continue;
    }

    const edge = parseEdge(line, edges.length, "topology-edge");
    if (edge) {
      currentGroup = null;
      edges.push(edge);
      state.started = true;
      lastSubject = { indent: line.indent, value: edge };
      continue;
    }
    fail(line.line, `无法识别 topology 指令: ${line.text}`);
  }

  if (!nodes.length) fail(1, "topology 至少需要一个 node");
  if (!edges.length) fail(1, "topology 至少需要一条显式关系边；纯列表或对照应使用 matrix/filetree");
  for (const group of groups) {
    if (!group.nodeIds.length) fail(group.line, `group "${group.id}" 不能为空`);
  }
  for (const edge of edges) {
    for (const id of [edge.source, edge.target]) {
      if (!ids.has(id) || ids.get(id).kind !== "node") fail(edge.line, `边引用了未声明的节点 "${id}"`);
    }
  }
  return { nodes, groups, edges };
}

export function parseDiagram(body, meta) {
  const source = createDslSourceMap(body);
  const profile = parseProfile(meta);
  const lines = splitDslBlockLines(body, "diagram", fail);
  const state = {
    title: "",
    direction: "down",
    directionDeclared: false,
    started: false,
  };
  const parsed = profile === "statechart" ? parseStatechart(lines, state) : parseTopology(lines, state);
  if (!state.title) fail(1, "diagram 必须声明 title:");
  const clean = (item) => {
    const { owner: _owner, line: _line, ...rest } = item;
    return rest;
  };
  return validateDiagramModel({
    profile,
    title: state.title,
    direction: state.direction,
    nodes: parsed.nodes.map(clean),
    groups: parsed.groups.map(clean),
    edges: parsed.edges.map(clean),
    span: source.span,
    locations: Object.fromEntries(
      ["nodes", "groups", "edges"].map((key) => [
        key,
        parsed[key].map((item) => (item.line ? source.lineSpan(item.line - 1) : null)),
      ]),
    ),
    annotationOrder: Object.fromEntries(
      ["nodes", "edges"].map((key) => [key, parsed[key].map((item) => Object.keys(item.attributes))]),
    ),
  });
}

export function validateDiagramModel(model) {
  return validateDiagramStructure(model);
}
export function validateDiagramStructure(
  model,
  {
    text = (value) => {
      if (typeof value !== "string") fail(1, "diagram 模型：标签必须为文本");
      return value;
    },
    annotations = validateAnnotations,
  } = {},
) {
  const reject = (message) => fail(1, `diagram 模型：${message}`);
  if (
    !model ||
    !Object.hasOwn(PROFILE_LABELS, model.profile) ||
    typeof model.title !== "string" ||
    !model.title.trim() ||
    !["down", "right"].includes(model.direction)
  )
    reject("profile、标题或方向无效");
  const { nodes, groups, edges, profile } = model;
  if (
    !Array.isArray(nodes) ||
    !nodes.length ||
    !Array.isArray(groups) ||
    !Array.isArray(edges) ||
    !edges.length
  )
    reject("节点或关系缺失");
  for (const key of ["nodes", "edges"]) {
    const orders = model.annotationOrder?.[key];
    if (!Array.isArray(orders) || orders.length !== model[key].length) reject("作者属性顺序缺失");
    orders.forEach((order, index) => {
      if (
        !Array.isArray(order) ||
        new Set(order).size !== order.length ||
        order.length !== Object.keys(model[key][index]?.attributes ?? {}).length ||
        order.some((name) => typeof name !== "string" || !Object.hasOwn(model[key][index].attributes, name))
      )
        reject("作者属性顺序与属性不一致");
    });
  }
  const ids = new Set();
  const nodeIds = new Set();
  const register = (item) => {
    if (!item || typeof item.id !== "string" || !ID_RE.test(item.id) || ids.has(item.id))
      reject("ID 无效或重复");
    ids.add(item.id);
    text(item.label, "code");
  };
  for (const node of nodes) {
    register(node);
    nodeIds.add(node.id);
    if (
      !Number.isSafeInteger(node.order) ||
      node.order < -1 ||
      (!node.pseudo && typeof node.hot !== "boolean")
    )
      reject("节点顺序或重点状态无效");
    annotations(node.attributes, reject);
    if (profile === "statechart") {
      if (
        !["state", "start", "end"].includes(node.kind) ||
        (node.pseudo
          ? !["start", "end"].includes(node.id) || node.kind !== node.id || text(node.label, "code") !== ""
          : node.kind !== "state" || !text(node.label, "code") || ["start", "end"].includes(node.id))
      )
        reject("状态或伪节点无效");
    } else {
      if (
        node.kind !== "component" ||
        !text(node.label, "code") ||
        !Array.isArray(node.details) ||
        node.details.some((value) => !text(value, "prose"))
      )
        reject("组件或职责无效");
    }
    for (const key of Object.keys(node.attributes))
      if (!["sources", "note", ...(profile === "topology" ? ["port", "shape", "color"] : [])].includes(key))
        reject("节点属性不适用当前 profile");
    if (
      (node.attributes.shape && !figureShapes.includes(node.attributes.shape)) ||
      (node.attributes.color && !validFigureColor(node.attributes.color))
    )
      reject("图形样式无效");
    const port = node.attributes.port;
    if (
      port !== undefined &&
      (typeof port !== "string" || !/^\d{1,5}$/u.test(port) || Number(port) < 1 || Number(port) > 65535)
    )
      reject("端口无效");
  }
  if (profile === "statechart" && groups.length) reject("状态机不支持组件分组");
  const membership = new Map();
  for (const group of groups) {
    register(group);
    if (group.attributes) {
      if (Object.keys(group.attributes).some((key) => !["sources", "note", "color"].includes(key)))
        reject("分组属性不适用");
      annotations(group.attributes, reject);
      if (group.attributes.color && !validFigureColor(group.attributes.color)) reject("分组颜色无效");
    }
    if (!Number.isSafeInteger(group.order) || group.order < 0) reject("分组顺序无效");
    if (!text(group.label, "code") || !Array.isArray(group.nodeIds) || !group.nodeIds.length)
      reject("分组为空");
    for (const id of group.nodeIds) {
      if (!nodeIds.has(id) || membership.has(id)) reject("分组节点无效或重复归属");
      membership.set(id, group.id);
    }
  }
  if (profile === "topology")
    for (const node of nodes)
      if (node.groupId !== (membership.get(node.id) ?? null)) reject("分组归属不一致");
  const edgeIds = new Set();
  for (const edge of edges) {
    if (
      !edge ||
      typeof edge.id !== "string" ||
      edgeIds.has(edge.id) ||
      !nodeIds.has(edge.source) ||
      !nodeIds.has(edge.target) ||
      !Object.hasOwn(EDGE_KINDS, edge.arrow) ||
      EDGE_KINDS[edge.arrow] !== edge.kind ||
      typeof text(edge.label, "code") !== "string" ||
      typeof edge.hot !== "boolean"
    )
      reject("边的端点、ID 或箭头语义无效");
    edgeIds.add(edge.id);
    annotations(edge.attributes, reject);
    if (profile === "statechart" && (edge.target === "start" || edge.source === "end"))
      reject("状态机伪节点方向无效");
    for (const key of Object.keys(edge.attributes))
      if (
        !["sources", "note", ...(profile === "statechart" ? ["guard", "effect"] : ["color"])].includes(key) ||
        (key === "color"
          ? !validFigureColor(edge.attributes.color)
          : key !== "sources" &&
            typeof text(edge.attributes[key], key === "note" ? "prose" : "code") !== "string")
      )
        reject("边属性不适用当前 profile");
  }
  return model;
}
