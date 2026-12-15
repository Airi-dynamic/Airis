/** chain syntax and domain invariants; no presentation dependencies. */
import {
  addDslAnnotation,
  cleanDslAnnotations,
  createDslAnnotations,
  splitDslBlockLines,
} from "../../dsl/syntax/dsl-annotation-model.mjs";
import { protectDslInlineCode } from "../../dsl/syntax/dsl-code-spans.mjs";
import { createDslSourceMap } from "../../dsl/syntax/dsl-model-source.mjs";
import { validateAnnotations, validateProse } from "../../domain/domain-model-validation.mjs";
import { treeFenceTitle } from "../../markdown/tree-fence-meta.mjs";

const ID_SOURCE = String.raw`[A-Za-z_][A-Za-z0-9_.-]*`;

const ID_RE = new RegExp(`^${ID_SOURCE}$`, "u");

const PATH_RE = new RegExp(String.raw`^path\s+(${ID_SOURCE})(?:\s*:\s*(.*))?$`, "du");

const STEP_RE = new RegExp(String.raw`^(!\s+)?step\s+(${ID_SOURCE})\s*:\s*(.*)$`, "du");

const SPAN_RE = new RegExp(String.raw`^(!\s+)?span\s+(${ID_SOURCE})\.\.(${ID_SOURCE})\s*:\s*(.*)$`, "du");

const BREAK_RE = new RegExp(String.raw`^break\s+after\s+(${ID_SOURCE})$`, "u");

const INLINE_COMMENT_RE = /\s\/\/\s/u;

const INLINE_SOURCE_RE = /(?:^|[\s（(])@?[A-Za-z0-9_./-]+\.[A-Za-z0-9_-]+\s*:?[ \t]*L\d/u;

export class ChainSyntaxError extends Error {
  constructor(message, dslLine = 1) {
    super(message);
    this.name = "ChainSyntaxError";
    this.dslLine = dslLine;
  }
}

function fail(line, message) {
  throw new ChainSyntaxError(message, line);
}

function registerId(ids, id, kind, line) {
  if (!ID_RE.test(id)) fail(line, `flow 的 ${kind} ID 非法: ${id}`);
  if (ids.has(id)) fail(line, `flow ID 重复声明: ${id}`);
  ids.set(id, { kind, line });
}

function validateVisibleText(text, line, kind) {
  text = protectDslInlineCode(text).text;
  if (INLINE_COMMENT_RE.test(text)) {
    fail(line, `flow 的 ${kind} 不能内嵌 // 注释；请改用所属图元的 @note:`);
  }
  if (INLINE_SOURCE_RE.test(text)) {
    fail(line, `flow 的 ${kind} 不能内嵌源码坐标；请改用所属图元的 @source:`);
  }
}

function finishPath(path) {
  if (!path) return;
  if (path.pendingLink) fail(path.pendingLink.line, `path ${path.id} 的 link 后缺少 step`);
  if (path.steps.length < 2) fail(path.line, `path ${path.id} 至少需要两个 step`);
  const order = new Map(path.steps.map((step, index) => [step.id, index]));
  for (const span of path.spans) {
    if (!order.has(span.start) || !order.has(span.end)) {
      fail(span.line, `span ${span.start}..${span.end} 必须引用同一路径内的 step`);
    }
    span.startIndex = order.get(span.start);
    span.endIndex = order.get(span.end);
    if (span.startIndex > span.endIndex) fail(span.line, `span ${span.start}..${span.end} 不能反向引用`);
  }
  for (const item of path.breakAfter) {
    const index = order.get(item.id);
    if (index === undefined) fail(item.line, `break 引用了 path ${path.id} 中不存在的 step ${item.id}`);
    if (index === path.steps.length - 1)
      fail(item.line, `break after 不能引用 path ${path.id} 的最后一个 step`);
    item.index = index;
  }
  path.breakAfter = [...new Map(path.breakAfter.map((item) => [item.id, item])).values()];
}

export function parseChain(body, meta) {
  const title = treeFenceTitle(meta);
  if (!title) fail(1, "flow 标题必填，必须写在 fence 的 info string 中");
  if (title === "线性处理链") fail(1, "flow 标题不能使用占位文本“线性处理链”；请说明这条路径的实际语义");
  validateVisibleText(title, 1, "标题");
  const ids = new Map();
  const paths = [];
  const prose = [];
  const connections = [];
  const source = createDslSourceMap(body);
  const proseSpans = [];
  let path = null;
  let subject = null;

  for (const line of splitDslBlockLines(body, "flow", fail)) {
    if (!line.text) continue;
    if (line.text === ">" || line.text.startsWith("> ")) {
      if (line.indent !== 0) fail(line.line, "flow 的 > 说明只能位于块顶层");
      finishPath(path);
      path = null;
      subject = null;
      const proseLine = line.text === ">" ? "" : line.raw.replace(/^> ?/u, "");
      validateVisibleText(proseLine, line.line, "> 说明");
      prose.push(proseLine);
      proseSpans.push(source.lineSpan(line.line - 1));

      continue;
    }

    const attribute = /^@(\w+):\s*(.*)$/du.exec(line.text);
    if (attribute) {
      if (!subject || line.indent !== subject.indent + 2) {
        fail(line.line, "flow 属性必须额外缩进两个空格并紧随 path、step、link 或 span");
      }
      try {
        addDslAnnotation(subject.value.annotations, attribute[1], attribute[2], line.line, "flow");
      } catch (error) {
        fail(
          line.line,
          error instanceof Error ? error.message.replace(/^flow 第 \d+ 行/u, "flow") : String(error),
        );
      }
      continue;
    }

    let match;
    if ((match = PATH_RE.exec(line.text))) {
      if (line.indent !== 0) fail(line.line, "path 必须位于 chain 块顶层");
      finishPath(path);
      registerId(ids, match[1], "path", line.line);
      const label = (match[2] ?? "").trim();
      validateVisibleText(label, line.line, `path ${match[1]} 的显示名`);
      path = {
        id: match[1],
        label,
        line: line.line,
        annotations: createDslAnnotations(),
        steps: [],
        links: [],
        spans: [],
        breakAfter: [],
        pendingLink: null,
        sealed: false,
      };
      paths.push(path);
      subject = { indent: 0, value: path };
      continue;
    }

    const cross = /^connect\s+([A-Za-z_][\w.-]*)\s*(-->|=>|->)\s*([A-Za-z_][\w.-]*)(?:\s*:\s*(.*))?$/u.exec(
      line.text,
    );
    if (cross) {
      if (line.indent) fail(line.line, "connect 必须位于顶层");
      finishPath(path);
      path = null;
      const connection = {
        id: `connect-${connections.length + 1}`,
        source: cross[1],
        target: cross[3],
        arrow: cross[2],
        kind: { "->": "normal", "=>": "emphasis", "-->": "weak" }[cross[2]],
        label: cross[4] || "",
        hot: false,
        annotations: createDslAnnotations(),
        line: line.line,
      };
      validateVisibleText(connection.label, line.line, "connect 标签");
      connections.push(connection);
      subject = { indent: 0, value: connection };
      continue;
    }

    if (!path) fail(line.line, `flow 顶层只能声明 path 或 > 说明，收到: ${line.text}`);
    if (line.indent !== 2) fail(line.line, `path ${path.id} 的内容必须缩进两个空格`);

    if ((match = STEP_RE.exec(line.text))) {
      if (path.sealed) fail(line.line, `path ${path.id} 的 span/break 之后不能再声明 step`);
      const id = match[2];
      const label = match[3].trim();
      if (!label) fail(line.line, `step ${id}: 缺少显示文本`);
      validateVisibleText(label, line.line, `step ${id} 的显示文本`);
      registerId(ids, id, "step", line.line);
      const step = {
        id,
        label,
        hot: Boolean(match[1]),
        annotations: createDslAnnotations(),
        order: path.steps.length,
        line: line.line,
      };
      if (path.steps.length) {
        const previous = path.steps.at(-1);
        const link = path.pendingLink ?? {
          id: `${path.id}-link-${path.links.length + 1}`,
          arrow: "->",
          kind: "normal",
          label: "",
          hot: false,
          annotations: createDslAnnotations(),
          line: line.line,
        };
        link.source = previous.id;
        link.target = step.id;
        link.order = path.links.length;
        path.links.push(link);
        path.pendingLink = null;
      }
      path.steps.push(step);
      subject = { indent: 2, value: step };
      continue;
    }

    const linkMatch = /^(!\s+)?link\s+(-->|=>|->)(?:\s*:\s*(.*))?$/du.exec(line.text);
    if (linkMatch) {
      if (path.sealed) fail(line.line, `path ${path.id} 的 span/break 之后不能再声明 link`);
      if (!path.steps.length) fail(line.line, `path ${path.id} 的 link 之前需要 step`);
      if (path.pendingLink) fail(line.line, `path ${path.id} 不能连续声明两个 link`);
      const arrow = linkMatch[2];
      const label = (linkMatch[3] ?? "").trim();
      validateVisibleText(label, line.line, "link 标签");
      const link = {
        id: `${path.id}-link-${path.links.length + 1}`,
        arrow,
        kind: arrow === "=>" ? "emphasis" : arrow === "-->" ? "weak" : "normal",
        label,
        hot: Boolean(linkMatch[1]),
        annotations: createDslAnnotations(),
        line: line.line,
      };
      path.pendingLink = link;
      subject = { indent: 2, value: link };
      continue;
    }

    if ((match = SPAN_RE.exec(line.text))) {
      path.sealed = true;
      const label = match[4].trim();
      if (!label) fail(line.line, `span ${match[2]}..${match[3]}: 缺少显示文本`);
      validateVisibleText(label, line.line, `span ${match[2]}..${match[3]} 的标签`);
      const span = {
        id: `${path.id}-span-${path.spans.length + 1}`,
        start: match[2],
        end: match[3],
        label,
        hot: Boolean(match[1]),
        annotations: createDslAnnotations(),
        line: line.line,
      };
      path.spans.push(span);
      subject = { indent: 2, value: span };
      continue;
    }

    if ((match = BREAK_RE.exec(line.text))) {
      path.sealed = true;
      path.breakAfter.push({ id: match[1], line: line.line });
      subject = null;
      continue;
    }
    fail(line.line, `无法识别 chain 指令: ${line.text}`);
  }

  finishPath(path);
  if (!paths.length) fail(1, "flow 至少需要一个 path");
  if (paths.length > 1) {
    const unlabeled = paths.find((item) => !item.label);
    if (unlabeled) fail(unlabeled.line, `多 path chain 必须为 path ${unlabeled.id} 提供显示名`);
  }

  // Cross-path relationships share the authored step namespace, but their
  // generated identities must remain distinct from author-chosen IDs.
  const reserved = new Set(paths.flatMap((item) => [item.id, ...item.steps.map((step) => step.id)]));
  const stepIds = new Set(paths.flatMap((item) => item.steps.map((step) => step.id)));
  for (const [index, connection] of connections.entries()) {
    if (
      !stepIds.has(connection.source) ||
      !stepIds.has(connection.target) ||
      connection.source === connection.target
    )
      fail(connection.line, "connect 端点必须引用不同的已声明 step");
    let id = `connect-${index + 1}`;
    while (reserved.has(id)) id += "-edge";
    connection.id = id;
    reserved.add(id);
  }

  return validateChainModel({
    version: 1,
    title,
    paths: paths.map((item) => ({
      id: item.id,
      label: item.label,
      annotations: cleanDslAnnotations(item.annotations),
      steps: item.steps.map(({ line: _line, ...step }) => ({
        ...step,
        annotations: cleanDslAnnotations(step.annotations),
      })),
      links: item.links.map(({ line: _line, ...link }) => ({
        ...link,
        annotations: cleanDslAnnotations(link.annotations),
      })),
      spans: item.spans.map(({ line: _line, ...span }) => ({
        ...span,
        annotations: cleanDslAnnotations(span.annotations),
      })),
      breakAfter: item.breakAfter.map((entry) => entry.id),
    })),
    connections: connections.map(({ line: _line, ...item }) => ({
      ...item,
      annotations: cleanDslAnnotations(item.annotations),
    })),
    prose,
    span: source.span,
    locations: {
      prose: proseSpans,
      connections: connections.map((item) => source.lineSpan(item.line - 1)),
      paths: paths.map((item) => ({
        span: source.lineSpan(item.line - 1),
        steps: item.steps.map((entry) => source.lineSpan(entry.line - 1)),
        links: item.links.map((entry) => source.lineSpan(entry.line - 1)),
        spans: item.spans.map((entry) => source.lineSpan(entry.line - 1)),
        breakAfter: item.breakAfter.map((entry) => source.lineSpan(entry.line - 1)),
      })),
    },
  });
}

export function validateChainModel(model) {
  return validateChainStructure(model);
}
export function validateChainStructure(
  model,
  {
    text = (value, reject) => {
      if (typeof value !== "string") reject("显示文本缺失");
      return value;
    },
    annotations = validateAnnotations,
  } = {},
) {
  const reject = (message) => fail(1, `flow 模型：${message}`);
  if (!model || typeof model.title !== "string" || !model.title.trim()) reject("标题缺失");
  validateProse(model.prose, reject);
  if (!Array.isArray(model.paths) || !model.paths.length) reject("至少需要一个 path");
  const ids = new Set(),
    owned = new Set();
  const register = (item, kind) => {
    if (!item || owned.has(item)) reject("图元重复归属");
    owned.add(item);
    const authored = kind === "path" || kind === "step";
    if (!item || typeof item.id !== "string" || !ID_RE.test(item.id) || (authored && ids.has(item.id)))
      reject(`${kind} ID 无效或重复`);
    if (authored) ids.add(item.id);
    text(item.label, reject);
    annotations(item.annotations, reject);
  };
  for (const path of model.paths) {
    register(path, "path");
    if (model.paths.length > 1 && !text(path.label, reject)) reject("多 path 必须有显示名");
    if (
      !Array.isArray(path.steps) ||
      path.steps.length < 2 ||
      !Array.isArray(path.links) ||
      path.links.length !== path.steps.length - 1 ||
      !Array.isArray(path.spans) ||
      !Array.isArray(path.breakAfter)
    )
      reject("路径步骤或关系不完整");
    path.steps.forEach((step, index) => {
      register(step, "step");
      if (!text(step.label, reject) || step.order !== index || typeof step.hot !== "boolean")
        reject("步骤标签或顺序无效");
    });
    path.links.forEach((link, index) => {
      register(link, "link");
      const kind = { "->": "normal", "=>": "emphasis", "-->": "weak" }[link.arrow];
      if (
        !kind ||
        kind !== link.kind ||
        typeof link.hot !== "boolean" ||
        link.order !== index ||
        link.source !== path.steps[index].id ||
        link.target !== path.steps[index + 1].id
      )
        reject("link 必须连接相邻步骤且保留箭头语义");
    });
    for (const span of path.spans) {
      register(span, "span");
      if (
        !text(span.label, reject) ||
        typeof span.hot !== "boolean" ||
        !Number.isInteger(span.startIndex) ||
        !Number.isInteger(span.endIndex) ||
        span.startIndex > span.endIndex ||
        path.steps[span.startIndex]?.id !== span.start ||
        path.steps[span.endIndex]?.id !== span.end
      )
        reject("span 引用或顺序无效");
    }
    if (
      new Set(path.breakAfter).size !== path.breakAfter.length ||
      path.breakAfter.some((id) => !path.steps.slice(0, -1).some((step) => step.id === id))
    )
      reject("break 必须引用非末尾步骤");
  }
  const stepIds = new Set(model.paths.flatMap((path) => path.steps.map((step) => step.id)));
  for (const link of model.connections ?? []) {
    register(link, "connect");
    if (ids.has(link.id)) reject("connect ID 重复");
    ids.add(link.id);
    if (
      !stepIds.has(link.source) ||
      !stepIds.has(link.target) ||
      link.source === link.target ||
      !Object.hasOwn({ "->": "normal", "=>": "emphasis", "-->": "weak" }, link.arrow) ||
      link.kind !== { "->": "normal", "=>": "emphasis", "-->": "weak" }[link.arrow]
    )
      reject("connect 端点或箭头无效");
  }
  return model;
}
