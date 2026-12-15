#!/usr/bin/env node
/**
 * Align trailing comments inside Markdown code fences. Which marker a fence may
 * align on, and whether its trailing marker is a comment at all, comes from the
 * single language registry in scripts/authoring/comments/code-comment-syntax.mjs: `//` for the C
 * family, `#` for scripts and configs, `--` for SQL, `;` for zone files, and a
 * documentation-convention `#` for record blocks that have no inline comment
 * syntax. A language whose trailing marker would be data (`.properties`, `ini`,
 * `Dockerfile`, `.dockerignore`, HTTP) is registered as `none` and is never
 * touched unless it explicitly carries doc-comments. That display convention
 * uses a lexically verified // marker in every registered language.
 *
 * `formatFence` 是渲染期入口（由 plugins/markdown/remark-align-comments.mjs 对每个 `code`
 * 节点调用），只改围栏文本；`formatMarkdown` 是整篇入口，供本地格式化
 * 使用。两者共用同一套对齐内核，因此“渲染出来的样子”就是“格式化器会写下的
 * 样子”，源码不必预先对齐。
 *
 * Safety contract:
 * - only whitespace immediately before an existing trailing marker changes;
 * - the complete comment text stays byte-for-byte stable, including a copied
 *   source tail followed by the full-width `；` documentation separator;
 * - structural source comments on namespace closers and include guards are
 *   also kept verbatim even when no documentation explanation follows;
 * - author-side formatting keeps bound source excerpts byte-for-byte stable;
 *   render-side formatting aligns their display copy before tokenization and
 *   coordinate mapping, without changing original source or comment text;
 * - strings, character literals, raw strings, backtick raw strings (Go), block
 *   comments and shell parameter expansions are skipped by a small stateful
 *   lexer, so a marker inside them is not mistaken for a comment;
 * - in the record blocks without comment syntax the marker must have whitespace
 *   on both sides, so `#9138` or `#fff` stays data;
 * - blank lines, standalone comments and uncommented statements end a group;
 *   pure C-family closing delimiters are transparent and remain byte-identical;
 * - long code lines stay local instead of pushing a whole group far to the right.
 */
import { findComment } from "../../languages/comment-lexer.mjs";
export { findComment, findLineComment } from "../../languages/comment-lexer.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { displayWidth } from "../../src/shared/text-width.mjs";
import { alignTrailingColumn } from "../../src/shared/trailing-alignment.mjs";
import { alignmentSyntax, commentSyntax } from "../../scripts/authoring/comments/code-comment-syntax.mjs";
import { analyzeCodeDisplay } from "../../scripts/authoring/comments/code-annotation-model.mjs";
import { parseDocument } from "yaml";
import { implicitSourceUnits } from "../../compiler/source/bindings/source-implicit.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Render and local formatting read the same repository configuration.
export let COMMENT_FORMATS = { gap: 4, maxColumn: 100, verboseGap: 8, verboseCommentWidth: 48 };

function probeCommentFormats() {
  for (const start of [__dirname, process.cwd()]) {
    let dir = path.resolve(start);
    for (let depth = 0; depth < 16; depth += 1) {
      const configFile = path.join(dir, "project.yaml");
      if (fs.existsSync(configFile)) {
        try {
          const cfg = parseDocument(fs.readFileSync(configFile, "utf8"), {
            schema: "core",
            uniqueKeys: true,
          }).toJS({ maxAliasCount: 0 });
          if (cfg.formats?.cppComments) COMMENT_FORMATS = cfg.formats.cppComments;
        } catch {
          /* 配置缺失或损坏时保留字面量 */
        }
        return;
      }
      const parent = path.dirname(dir);
      if (parent === dir) return;
      dir = parent;
    }
  }
}
probeCommentFormats();
/* C++ 源码的制表位约定。显式传给 displayWidth，不依赖共享模块的默认值：
   那个默认值改动不该静默改变本格式化器重写源码的结果。 */
const TAB_SIZE = 4;

function splitLines(text) {
  const lines = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== "\n" && text[index] !== "\r") continue;
    const end = index;
    let eol = text[index];
    if (text[index] === "\r" && text[index + 1] === "\n") {
      eol = "\r\n";
      index += 1;
    }
    lines.push({ content: text.slice(start, end), eol });
    start = index + 1;
  }
  if (start < text.length || text.length === 0) {
    lines.push({ content: text.slice(start), eol: "" });
  }
  return lines;
}

function parseFence(line) {
  const match = /^( {0,3})(`{3,}|~{3,})(.*)$/u.exec(line);
  if (!match) return null;
  const marker = match[2];
  const info = match[3].trim();
  return { char: marker[0], length: marker.length, info };
}

function closesFence(line, fence) {
  const match = /^( {0,3})(`{3,}|~{3,})[ \t]*$/u.exec(line);
  return Boolean(match && match[2][0] === fence.char && match[2].length >= fence.length);
}

/** 围栏语言与 info 记号 → 注释画像；null 表示本围栏不参与对齐。 */
function fenceProfile(info) {
  const tokens = info.toLowerCase().split(/\s+/u).filter(Boolean);
  if (tokens.includes("doc-comments") && commentSyntax(tokens[0]))
    return { lexer: "doc", language: tokens[0], markers: ["//", "//@", "#@", "<!--@"] };
  /* 文档会用 `text dockerignore` 这类双 token 同时表达高亮语法与真实文件
     类型。真实类型仍决定行尾 marker 是否合法；只要有一个 token 属于行尾
     marker 是数据的语言，本围栏就不参与对齐，否则对齐会把空白塞进值或
     pattern 中间。首 token 决定高亮语言，也因此决定用哪种 marker 对齐。 */
  if (tokens.some((token) => commentSyntax(token)?.align === "none")) return null;
  return alignmentSyntax(tokens[0] ?? "");
}

/** 去掉 marker 与紧随其后的一个空白后的注释正文宽度。 */
function commentBodyWidth(comment, profile) {
  const marker = profile.markers.find((value) => comment.startsWith(value)) ?? "";
  return displayWidth(comment.slice(marker.length).replace(/^[ \t]/u, ""), TAB_SIZE);
}

function alignGroup(group, options, changes, groupId) {
  const { gap, maxColumn } = options;
  /* 短标签保留调用方指定的最小间距；长讲解需要更清楚的代码/注释沟槽。
     48 个显示列约等于 24 个汉字，达到这个密度后把最小间距扩到 8 格。
     这是组级决定，因此同一段不会出现部分 4 格、部分 8 格的锯齿边界。 */
  const effectiveGap = group.some((row) => row.commentWidth >= COMMENT_FORMATS.verboseCommentWidth)
    ? Math.max(gap, COMMENT_FORMATS.verboseGap)
    : gap;
  /* 超过列宽上限的声明在本行使用最小间距；同一段中的短声明仍共享
     一个注释列。 */
  const starts = alignTrailingColumn(
    group.map((row) => ({ end: row.codeWidth })),
    {
      gap: effectiveGap,
      maxColumn,
    },
  );
  group.forEach((row, index) => {
    row.targetColumn = starts[index];
    row.padding = " ".repeat(starts[index] - row.codeWidth);
  });

  for (const row of group) {
    const after = `${row.code}${row.padding}${row.comment}`;
    if (after === row.before) continue;
    changes.push({
      line: row.lineNumber,
      before: row.before,
      after,
      group: groupId,
      commentColumn: row.targetColumn,
    });
    row.line.content = after;
  }
}

const freshState = () => ({ blockComment: false, rawDelimiter: null, backtick: false, quote: null });

/** 原地对齐一段围栏内容（`lines` 是 splitLines 的结果）。
 *
 * 只重写 `line.content` 里 marker 之前的空白；`counter` 跨围栏累计组号，使
 * `changedGroups` 在多围栏文档里仍然互不相撞。 */
function alignFenceLines(lines, profile, options, changes, counter) {
  let group = [];
  const lexerState = freshState();
  const flush = () => {
    if (group.length === 0) return;
    counter.value += 1;
    alignGroup(group, options, changes, counter.value);
    group = [];
  };
  const cFamily = profile.lexer === "c";
  const annotations =
    profile.lexer === "doc"
      ? new Map(
          analyzeCodeDisplay({
            text: lines.map((line) => line.content).join("\n"),
            language: profile.language,
            meta: "doc-comments",
          }).annotations.map((item) => [item.line, item.start]),
        )
      : null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const commentIndex = annotations
      ? (annotations.get(index) ?? -1)
      : findComment(line.content, lexerState, profile);
    if (commentIndex === -1) {
      // Unannotated closing delimiters do not introduce another explanation
      // unit. Keep one column across a control block without rewriting its
      // braces, literal contents, or standalone source comments.
      const structuralClose =
        cFamily &&
        !lexerState.blockComment &&
        !lexerState.rawDelimiter &&
        !lexerState.backtick &&
        !lexerState.quote &&
        /^[ \t]*[}\])]+[,;]?[ \t]*$/u.test(line.content);
      if (!structuralClose) flush();
      continue;
    }
    /* 对齐只改 marker 前的空白，绝不改注释正文。全角 `；` 既可能分隔
       源码原注释与讲解，也可能只是自动讲解内部的分句，不能再据此跳过
       整行；否则长解释恰好会全部绕开注释列整理。 */
    const rawCode = line.content.slice(0, commentIndex);
    const comment = line.content.slice(commentIndex);
    /* 结构性源码注释：命名空间收尾与 include guard 的原注释即使没有讲解也
       保持逐字原样，不进入注释列。 */
    const verbatimSourceComment =
      cFamily &&
      ((rawCode.trim() === "}" && /^\/\/\s*namespace\b/u.test(comment)) ||
        (/^\s*#endif\b/u.test(rawCode) && /^\/\//u.test(comment)));
    if (verbatimSourceComment) {
      flush();
      continue;
    }
    const code = rawCode.replace(/[ \t]+$/u, "");
    if (code.trim() === "") {
      flush();
      continue;
    }
    const row = {
      line,
      lineNumber: index + 1,
      before: line.content,
      code,
      codeWidth: displayWidth(code, TAB_SIZE),
      comment,
      commentWidth: commentBodyWidth(comment, profile),
      padding: "",
      targetColumn: 0,
    };
    /* public:/protected:/private: 是结构标签，不是成员声明。让它们独立成组，
       避免短标签把成员列纳入错误的统一宽度；标签注释保持紧邻，成员字段
       则从下一行开始建立自己的对齐列。 */
    if (cFamily && /^(?:public|protected|private)\s*:\s*$/u.test(code.trim())) {
      flush();
      group.push(row);
      flush();
      continue;
    }
    group.push(row);
  }
  flush();
}

function commentOptions({ gap = COMMENT_FORMATS.gap, maxColumn = COMMENT_FORMATS.maxColumn } = {}) {
  if (!Number.isInteger(gap) || gap < 1) throw new TypeError("gap must be a positive integer");
  if (!Number.isInteger(maxColumn) || maxColumn <= gap) {
    throw new TypeError("maxColumn must be an integer greater than gap");
  }
  return { gap, maxColumn };
}

/** 对齐单个围栏的内容。渲染期只需要这一支：Markdown 正文一个字都不改，
 *  改写的是进入高亮/输出前的那段围栏文本。`info` 是围栏 info string。 */
export function formatFence(value, info, options = {}) {
  const settings = commentOptions(options);
  const profile = fenceProfile(String(info ?? ""));
  if (profile === null) return String(value);
  const lines = splitLines(String(value));
  alignFenceLines(lines, profile, settings, [], { value: 0 });
  return lines.map((line) => line.content + line.eol).join("");
}

export function formatMarkdown(
  source,
  { gap = COMMENT_FORMATS.gap, maxColumn = COMMENT_FORMATS.maxColumn } = {},
) {
  const settings = commentOptions({ gap, maxColumn });
  const lines = splitLines(source);
  const changes = [];
  const counter = { value: 0 };
  const bound = new Set(
    implicitSourceUnits(source).flatMap((unit) => (unit.excerpt ? [unit.excerpt.position.start.line] : [])),
  );

  const align = (info, from, to) => {
    if (bound.has(from) && !info.split(/\s/u).includes("doc-comments")) return;
    const profile = fenceProfile(info);
    if (profile === null) return;
    const local = [];
    alignFenceLines(lines.slice(from, to), profile, settings, local, counter);
    for (const change of local) changes.push({ ...change, line: from + change.line });
  };

  let fence = null;
  let start = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (fence === null) {
      const opening = parseFence(line.content);
      if (opening !== null) {
        fence = opening;
        start = index + 1;
      }
    } else if (closesFence(line.content, fence)) {
      align(fence.info, start, index);
      fence = null;
    }
  }
  if (fence !== null) align(fence.info, start, lines.length);

  return {
    text: lines.map((line) => line.content + line.eol).join(""),
    changes,
    changedGroups: new Set(changes.map((change) => change.group)).size,
  };
}
