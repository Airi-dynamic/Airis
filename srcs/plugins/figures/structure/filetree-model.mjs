/** filetree syntax and domain invariants; no presentation dependencies. */
import {
  addDslAnnotation,
  cleanDslAnnotations,
  createDslAnnotations,
} from "../../dsl/syntax/dsl-annotation-model.mjs";
import { protectDslInlineCode } from "../../dsl/syntax/dsl-code-spans.mjs";
import { treeFenceTitle } from "../../markdown/tree-fence-meta.mjs";
import { filetreeSourceLines } from "./filetree-lines.mjs";
import { validateAnnotations, validateProse } from "../../domain/domain-model-validation.mjs";
import {
  splitFiletreePathDescription,
  splitFiletreeInlineComment,
  splitFiletreeColonDescription,
} from "../../../src/shared/figures/filetree-label.mjs";

const NODE_RE = /^(!\s+)?(dir|file|region|symbol)\s+(.+?)(?:\s+:\s+(.+))?$/du;

const ALLOWED_CHILDREN = {
  dir: new Set(["dir", "file", "region"]),
  file: new Set(["region", "symbol"]),
  region: new Set(["dir", "file", "region", "symbol"]),
  symbol: new Set(["region", "symbol"]),
};

export class FiletreeSyntaxError extends Error {
  constructor(message, dslLine = 1) {
    super(message);
    this.name = "FiletreeSyntaxError";
    this.dslLine = dslLine;
  }
}

function fail(line, message) {
  throw new FiletreeSyntaxError(message, line);
}

export function cleanNode(node, positions = false) {
  return {
    kind: node.kind,
    label: node.label,
    ...(node.type ? { type: node.type } : {}),
    ...(node.description ? { description: node.description } : {}),
    ...(node.important ? { important: true } : {}),
    annotations: cleanDslAnnotations(node.annotations),
    children: node.children.map((child) => cleanNode(child, positions)),
    ...(positions ? { line: node.line, span: node.span } : {}),
  };
}

/** Keep directory-only source classification shared with maintenance readers. */
export function isFiletreeDirectorySource(value) {
  const text = String(value ?? "").trim();
  return /^[A-Za-z0-9_./*+-]+\/?$/u.test(text) && !/:L?\d/u.test(text) && !/^L\d/u.test(text);
}

/** One finalized node or prose record at a time. Parent ordinals and source
 * positions do not require a complete tree, source-line table or recursive
 * cleanup copy. A paged producer can persist each record before requesting
 * the next; the traditional parser below consumes this exact grammar too. */
export function* parseFiletreeRecords(body, meta, { signal } = {}) {
  const title = treeFenceTitle(meta);
  if (!title) fail(1, "filetree 标题必填，必须写在 fence 的 info string 中");
  const stack = [];
  let subject = null,
    proseStarted = false,
    ordinal = 0,
    roots = 0,
    end = { line: 1, column: 1, offset: 0 };
  for (const line of filetreeSourceLines(body, fail)) {
    signal?.throwIfAborted();
    end = line.span.end;
    if (!line.text) continue;
    if (line.text === ">" || line.text.startsWith("> ")) {
      if (line.indent !== 0) fail(line.line, "filetree 的 > 说明只能位于块顶层");
      if (subject) {
        yield { kind: "node", ...subject };
        subject = null;
      }
      proseStarted = true;
      yield { kind: "prose", text: line.text === ">" ? "" : line.raw.replace(/^> ?/u, ""), span: line.span };
      continue;
    }
    const attribute = /^@(\w+):\s*(.*)$/du.exec(line.text);
    if (attribute) {
      if (!subject || line.indent !== subject.indent + 2) {
        fail(line.line, "filetree 属性必须额外缩进两个空格并紧随 dir、file、region 或 symbol");
      }
      try {
        /* 目录节点没有可诚实声明的代码行。Filetree 单独允许 path-only
           @source，把它渲染为文件标签；其它 DSL 仍坚持 path:Lx-Ly。 */
        const pathOnly = attribute[1] === "source" && isFiletreeDirectorySource(attribute[2]);
        if (pathOnly) {
          if (subject.node.kind !== "dir") {
            fail(
              line.line,
              "filetree 只有 dir 节点可使用不带行号的目录来源；file、region、symbol 必须写 path:Lx-Ly",
            );
          }
          const location = attribute[2].trim();
          if (subject.node.annotations.sources.some((source) => source.location === location)) {
            fail(line.line, `filetree 第 ${line.line} 行重复声明了源码来源 ${location}`);
          }
          subject.node.annotations.sources.push({ location });
        } else {
          addDslAnnotation(subject.node.annotations, attribute[1], attribute[2], line.line, "filetree");
        }
      } catch (error) {
        fail(line.line, error instanceof Error ? error.message : String(error));
      }

      continue;
    }

    if (proseStarted) fail(line.line, "filetree 的结构节点不能出现在块尾 > 说明之后");
    if (subject) yield { kind: "node", ...subject };
    const protectedCode = protectDslInlineCode(line.text);
    const match = NODE_RE.exec(protectedCode.text);
    if (!match) {
      fail(line.line, `filetree 节点必须显式声明 dir、file、region 或 symbol，收到: ${line.text}`);
    }
    // A colon or arrow inside an already-started comment is ordinary prose.
    // NODE_RE may provisionally split that colon; reunite its suffix before
    // parsing the identity so responsibilities cannot leak into code labels.
    const commentPrefix = splitFiletreeInlineComment(match[3].trim());
    const implicitComment = commentPrefix
      ? {
          label: commentPrefix.label,
          description: commentPrefix.description + (match[4] ? ` : ${match[4]}` : ""),
        }
      : null;
    let label = implicitComment?.label ?? match[3].trim();
    let type = "";
    const markedType = /^(.*?)\s+\[type="([^"]+)"\]\s*$/u.exec(label);
    const arrowType = /^(.*?)\s+->\s+(.+)$/u.exec(label);
    if (markedType) {
      label = markedType[1].trim();
      type = markedType[2].trim();
    } else if (arrowType) {
      label = arrowType[1].trim();
      type = arrowType[2].trim();
    }
    const legacyDescription =
      !match[4] && !implicitComment && !type
        ? (() => {
            const colon = splitFiletreeColonDescription(label);
            return colon
              ? {
                  label: protectedCode.restore(colon.label),
                  description: protectedCode.restore(colon.description),
                }
              : splitFiletreePathDescription(protectedCode.restore(label));
          })()
        : null;
    const node = {
      kind: match[2],
      label: legacyDescription?.label ?? protectedCode.restore(label),
      type: protectedCode.restore(type),
      description:
        legacyDescription?.description ??
        protectedCode.restore((implicitComment?.description ?? match[4] ?? "").trim()),
      important: Boolean(match[1]),
      line: line.line,
      span: line.span,
      annotations: createDslAnnotations(),
      children: [],
    };

    if (!node.label) fail(line.line, `filetree 的 ${node.kind} 名称不能为空`);
    if ((markedType || arrowType) && !node.type) fail(line.line, "filetree 类型后缀不能为空");
    if (node.kind === "dir" && !node.label.endsWith("/")) {
      fail(line.line, `dir 必须以 / 结尾，收到: ${node.label}`);
    }
    if (node.kind === "file" && node.label.endsWith("/")) {
      fail(line.line, `file 不能以 / 结尾，收到: ${node.label}`);
    }

    while (stack.length && stack.at(-1).indent >= line.indent) stack.pop();
    const parent = stack.at(-1) ?? null;
    if (!parent) {
      if (line.indent !== 0) fail(line.line, "filetree 根节点不能缩进");
      if (node.kind !== "dir" && node.kind !== "file")
        fail(line.line, "filetree 根节点必须是实际 dir 或 file；region/symbol 需要归入对应路径");
      roots++;
    } else {
      if (line.indent !== parent.indent + 2) fail(line.line, "filetree 不允许缩进跳级");
      if (!ALLOWED_CHILDREN[parent.kind].has(node.kind))
        fail(line.line, `${parent.kind} 不能直接包含 ${node.kind}`);
    }
    const index = ordinal++;
    stack.push({ indent: line.indent, kind: node.kind, ordinal: index });
    subject = {
      indent: line.indent,
      depth: line.indent / 2,
      ordinal: index,
      parent: parent?.ordinal ?? null,
      node,
    };
  }
  if (subject) yield { kind: "node", ...subject };
  if (!roots) fail(1, "filetree 至少需要一个 dir 或 file 根节点");
  yield { kind: "end", title, count: ordinal, span: { start: { line: 1, column: 1, offset: 0 }, end } };
}

export function parseFiletree(body, meta) {
  const roots = [],
    prose = [],
    proseSpans = [],
    stack = [];
  let title, span;
  for (const record of parseFiletreeRecords(body, meta)) {
    if (record.kind === "prose") {
      prose.push(record.text);
      proseSpans.push(record.span);
    } else if (record.kind === "end") {
      title = record.title;
      span = record.span;
    } else {
      const node = record.node;
      // Preserve the public syntax record without cloning a completed subtree.
      for (const key of ["type", "description", "important"]) if (!node[key]) delete node[key];
      stack.length = record.depth;
      if (stack.length) stack.at(-1).children.push(node);
      else roots.push(node);
      stack.push(node);
    }
  }
  return validateFiletreeModel({ version: 1, title, roots, prose, span, proseSpans });
}

export function validateFiletreeModel(model) {
  return validateFiletreeStructure(model);
}

/** Shared topology and path invariants for syntax and typed domain models. */
export function validateFiletreeStructure(model, { label = (node) => node.label, validateNode } = {}) {
  const reject = (message) => fail(1, `filetree 模型：${message}`);
  if (!model || typeof model.title !== "string" || !model.title.trim()) reject("标题缺失");
  validateProse(model.prose, reject);
  if (!Array.isArray(model.roots) || !model.roots.length) reject("至少需要一个 dir 或 file 根节点");
  const seen = new Set();
  const pending = [{ nodes: model.roots, parent: null, index: 0 }];
  while (pending.length) {
    const current = pending.at(-1);
    if (current.index === current.nodes.length) {
      pending.pop();
      continue;
    }
    const node = current.nodes[current.index++],
      parent = current.parent;
    if (!node || seen.has(node)) reject("节点循环或重复归属");
    seen.add(node);
    if (
      !Object.hasOwn(ALLOWED_CHILDREN, node.kind) ||
      typeof label(node) !== "string" ||
      !label(node).trim() ||
      !Array.isArray(node.children)
    )
      reject("节点种类、标签或子树无效");
    if (parent ? !ALLOWED_CHILDREN[parent.kind].has(node.kind) : !["dir", "file"].includes(node.kind))
      reject("节点包含关系无效");
    if (
      (node.kind === "dir" && !label(node).endsWith("/")) ||
      (node.kind === "file" && label(node).endsWith("/"))
    )
      reject("目录与文件路径不一致");
    if (validateNode) validateNode(node);
    else {
      for (const key of ["type", "description"])
        if (node[key] !== undefined && typeof node[key] !== "string") reject(`${key} 必须为文本`);
      validateAnnotations(node.annotations, reject);
    }
    if (
      node.kind !== "dir" &&
      node.annotations.sources.some((source) => isFiletreeDirectorySource(source.location))
    )
      reject("只有目录可使用不带行号的来源");
    if (node.children.length) pending.push({ nodes: node.children, parent: node, index: 0 });
  }
  return model;
}
