import { protectDslInlineCode } from "../../dsl/syntax/dsl-code-spans.mjs";
import { treeFenceTitle } from "../../markdown/tree-fence-meta.mjs";
import { parseInline, extractMarkedType } from "../../dsl/syntax/dsl-syntax.mjs";
import { createDslSourceMap } from "../../dsl/syntax/dsl-model-source.mjs";
import { validateProse } from "../../domain/domain-model-validation.mjs";

const PREFIX_ARROW_RE = /^(?:-->|->|=>|<-|←|→)\s*/u;
const HAND_DRAWN_ARROW_RE = /(?:─+|━+|═+)[►▶>]|[└├┌┐┘┬┴┼]/u;
const RESULT_TOKEN_RE = /\s=>\s+/gu;

export class CallchainSyntaxError extends Error {
  constructor(message, dslLine = 1) {
    super(message);
    this.name = "CallchainSyntaxError";
    this.dslLine = dslLine;
  }
}

const fail = (line, message) => {
  throw new CallchainSyntaxError("calltree 第 " + line + " 行" + message, line);
};

/**
 * Parse hierarchy and inline semantic roles without allocating presentation.
 * Hierarchy is exclusively expressed by exact two-space indentation.
 */
export function parseCallchain(body, meta) {
  const title = treeFenceTitle(meta);
  if (!title) {
    throw new CallchainSyntaxError("calltree 标题必须写在 fence 信息串中", 1);
  }
  if (/[\t\r\n]/u.test(title)) {
    throw new CallchainSyntaxError("calltree 标题必须是单行文本且不允许 Tab", 1);
  }

  const roots = [];
  const prose = [];
  const source = createDslSourceMap(body);
  const proseSpans = [];
  const stack = [{ depth: -1, children: roots }];
  let previousDepth = 0;
  let semanticNodes = 0;

  for (const [index, sourceLine] of String(body ?? "")
    .split("\n")
    .entries()) {
    const line = index + 1;
    if (!sourceLine.trim()) continue;
    if (sourceLine.includes("\t")) fail(line, "不允许 Tab；每级必须恰好使用两个空格");

    const indent = sourceLine.match(/^ */u)?.[0].length ?? 0;
    if (indent % 2 !== 0) fail(line, "的缩进不是两空格的整数倍");
    const depth = indent / 2;
    // Top-level prose belongs to the block, not to the invocation tree.
    // Indented prose still explains its actual parent node.
    if (depth === 0 && sourceLine.startsWith("> ")) {
      if (!sourceLine.slice(2).trim()) fail(line, "的说明节点不能为空");
      prose.push(sourceLine.slice(2));
      proseSpans.push(source.lineSpan(index));
      continue;
    }
    if (roots.length && depth > previousDepth + 1) fail(line, "发生层级跳跃");

    let value = sourceLine.slice(indent).trimEnd();
    if (value === ">") fail(line, "的说明节点不能为空");
    if (value.includes("★")) fail(line, "仍在使用旧重点符号 ★；请改用行首 !");

    if (value.startsWith("! ")) value = value.slice(2).trimStart();
    const structural = /^[?>=~^]\s/u.exec(value);
    const content = protectDslInlineCode(structural ? value.slice(2).trim() : value.trim()).text;
    if (!content) fail(line, "的节点内容不能为空");
    if (/^node\s+[\p{L}_][\p{L}\p{N}_-]*\s*:/u.test(content)) {
      fail(
        line,
        "包含 diagram 的 node 声明；调用链必须用缩进表示真实调用，不能把另一种 DSL 的语法当作节点文字",
      );
    }
    if (PREFIX_ARROW_RE.test(content)) {
      fail(line, "不能用手写箭头表达层级；请仅使用两空格缩进");
    }
    if (HAND_DRAWN_ARROW_RE.test(content)) {
      fail(line, "包含手绘树线或箭头；请改用缩进或行尾 >> [本端] RPC名 -> [对端] handler名");
    }

    const results = [...content.matchAll(RESULT_TOKEN_RE)];
    if (results.length > 1) fail(line, "只能声明一个 => 结果");
    const noteAt = content.indexOf("//");
    if (noteAt >= 0 && !content.slice(noteAt + 2).trim()) fail(line, "的 // 注释不能为空");

    const node = {
      line: sourceLine.slice(indent).trim(),
      dslLine: line,
      span: source.lineSpan(index),
      children: [],
    };
    try {
      node.item = parseCallchainItem(node.line);
    } catch (error) {
      fail(line, "：" + error.message);
    }
    while (stack.length > 1 && stack.at(-1).depth >= depth) stack.pop();
    stack.at(-1).children.push(node);
    stack.push({ depth, children: node.children });
    previousDepth = depth;

    const marker = structural?.[0]?.trim() ?? "";
    if (![">", "="].includes(marker)) semanticNodes += 1;
  }

  if (!roots.length) throw new CallchainSyntaxError("calltree 不能为空", 1);
  if (semanticNodes < 2) {
    throw new CallchainSyntaxError("calltree 至少需要两个调用、条件或回调节点", 1);
  }
  return validateCallchainModel({ version: 1, title, roots, prose, span: source.span, proseSpans });
}

function parseCallchainItem(raw) {
  let line = raw;
  let band = "";
  let hot = false;
  if (line.startsWith("! ")) {
    hot = true;
    line = line.slice(2).trim();
  }
  if (line.startsWith("= ")) band = "band";
  else if (line.startsWith("~ ")) band = "wave";
  else if (line.startsWith("^ ")) band = "unwind";
  if (band) line = line.slice(2).trim();
  const item = parseInline(line);
  extractMarkedType(item);
  item.hot ||= hot;
  if (band) item.kind = band;
  return item;
}

export function validateCallchainModel(model) {
  return validateCallchainStructure(model);
}

/** Hierarchy and minimum semantic content are shared by syntax and normalized IR. */
export function validateCallchainStructure(model, validateNode) {
  const reject = (message) => fail(1, `模型：${message}`);
  if (!model || typeof model.title !== "string" || !model.title.trim()) reject("标题缺失");
  validateProse(model.prose, reject);
  if (!Array.isArray(model.roots) || !model.roots.length) reject("调用树不能为空");
  const seen = new Set();
  let semanticNodes = 0;
  const walk = (nodes) => {
    for (const node of nodes) {
      if (!node || seen.has(node)) reject("节点循环或重复归属");
      seen.add(node);
      if (!Array.isArray(node.children) || (!validateNode && (typeof node.line !== "string" || !node.line)))
        reject("节点文字或子树缺失");
      const item = node.item;
      if (validateNode) validateNode(node);
      else {
        if (
          !item ||
          typeof item.text !== "string" ||
          !["code", "cond", "prose", "band", "wave", "unwind"].includes(item.kind)
        )
          reject("节点角色无效");
        for (const key of ["note", "ret", "type", "file", "loc"])
          if (item[key] !== undefined && typeof item[key] !== "string") reject(`${key} 必须为文本`);
        if (
          !Array.isArray(item.tags) ||
          item.tags.some((tag) => !tag || typeof tag.file !== "string" || typeof tag.loc !== "string")
        )
          reject("来源标记无效");
      }
      if (!["prose", "band"].includes(item.kind)) semanticNodes += 1;
      walk(node.children);
    }
  };
  walk(model.roots);
  if (semanticNodes < 2) reject("至少需要两个调用、条件或回调节点");
  return model;
}
