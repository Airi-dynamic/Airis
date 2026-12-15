/**
 * 变更清单 —— diff 文档的机器可读头部，取代原先的旁挂 review.json。
 *
 * 清单是文档本身的一部分（md 顶部的 airi-review 注释），因此只保留判定所需的最小
 * 信息：行号、逐行摘要、端点元数据。整份源码的 base64 与解码文本不再出现 —— 代码
 * 由作者贴在文档里，清单负责证明它没有被抄错。
 *
 * 这里只留**纯函数**：清单的解析与校验，以及读清单的人（渲染路径
 * remark-review-diff → review/source 在 Astro 里解析清单，只取 safePath /
 * lineDigest / rangeLabel）。清单的**产生**（git 溯源、工作树快照、createdAt）在
 * manifest-prepare.mjs。两者分开是硬要求而不是整洁偏好：Astro 快路径的前提是
 * 「渲染输入一个字节没变，产物就一个字节不变」，而渲染路径的 import 闭包只要够得着
 */
import { diffLines } from "diff";
import { digest } from "./digest.mjs";
import { parseMarkdownSyntax } from "../../compiler/document/syntax/markdown-parser.mjs";
import { reviewMetadataComments } from "../../compiler/review/review-metadata.mjs";

/* 对外表面不变（本模块的既有使用者继续从这里取 digest），实现搬去了 digest.mjs：
   渲染路径也只用这一个函数，不该为了它把 git 与时钟拉进 Astro 的 import 闭包。 */
export { digest };

export const safePath = (value) => {
  if (
    typeof value !== "string" ||
    !value ||
    value.includes("\0") ||
    value.includes("\\") ||
    value.startsWith("/") ||
    value.split("/").some((p) => p === ".." || p === "." || !p)
  )
    throw new Error(`无效的仓库相对路径: ${value}`);
  return value;
};
export function textLines(text) {
  if (!text) return [];
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  return lines.map((s) => s.replace(/\r?\n$/, ""));
}
export function changedLines(before, after) {
  let old = 1,
    next = 1;
  const removed = [],
    added = [];
  const parts = diffLines(before, after, { timeout: 10000 });
  if (!parts) throw new Error("源码差异计算超过 10 秒，请缩小路径范围");
  for (const part of parts) {
    const count = part.count;
    if (part.removed) {
      for (let i = 0; i < count; i++) removed.push(old++);
    } else if (part.added) {
      for (let i = 0; i < count; i++) added.push(next++);
    } else {
      old += count;
      next += count;
    }
  }
  return { before: removed, after: added };
}
/** 行摘要按去掉行尾空白后计算：编辑器自动去尾空白不该判成抄错。 */
export const lineDigest = (line) => digest(line.replace(/[ \t\r]+$/, "")).slice(0, 8);
export const isTestPath = (p) =>
  /(^|\/)(tests?|__tests__)\//i.test(p) || /(?:_test|\.test|\.spec)\.[^/]+$/i.test(p);
export const requiresNote = (file, text) =>
  !/\.(?:md|rst|txt)$/i.test(file) && !!text.trim() && !/^[\s{}()[\];,]+$/.test(text);
/** 清单随文档走，因此原先的文档↔快照绑定检查变成对清单自身摘要的校验。 */
export function parseManifest(markdown, { tree = parseMarkdownSyntax(markdown) } = {}) {
  const comments = reviewMetadataComments(tree);
  if (comments.length > 1)
    throw Object.assign(new Error("文档只能包含一个独立 airi-review 清单"), {
      code: "REVIEW_MANIFEST_DUPLICATE",
      line: comments[1].node.position?.start.line ?? 1,
    });
  const comment = comments[0];
  try {
    return parseManifestData(comment?.raw);
  } catch (error) {
    error.line = comment?.node.position?.start.line ?? 1;
    throw error;
  }
}
function parseManifestData(raw) {
  if (!raw) throw new Error("文档缺少 airi-review 清单");
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    if (/^[0-9a-f]{64}$/i.test(raw.trim()))
      throw new Error("旧式单哈希 airi-review 绑定没有 before/after；请用当前 CLI 重新 prepare");
    throw new Error("airi-review 清单不是合法 JSON，请重新 prepare");
  }
  const { id, ...body } = data;
  if (data.version !== 2 || digest(JSON.stringify(body)) !== id)
    throw new Error("清单版本或摘要无效，请重新 prepare");
  const commit = /^(?:[0-9a-f]{40}|EMPTY|INDEX|WORKTREE)$/;
  if (!commit.test(data.before ?? "") || !commit.test(data.after ?? ""))
    throw new Error("airi-review 清单必须明确记录 before 与 after 两个版本；提交须为完整 40 位 ID");
  if (data.before === data.after) throw new Error("airi-review 的 before 与 after 不能相同");
  for (const f of data.files) {
    if (f.oldPath) safePath(f.oldPath);
    if (f.newPath) safePath(f.newPath);
  }
  for (const c of data.context) safePath(c.path);
  return data;
}

/** 单行区间只写一个 L：`L19`，不写 `L19-L19`。 */
export const rangeLabel = (start, end) => (start === end ? `L${start}` : `L${start}-L${end}`);
/** 把行号压成 `L3-L7, L9` 形式，用于报错与清单摘要。 */
export function ranges(lines) {
  const out = [];
  for (const n of lines) {
    const last = out.at(-1);
    if (last && last[1] === n - 1) last[1] = n;
    else out.push([n, n]);
  }
  return out.map(([a, b]) => rangeLabel(a, b)).join(", ");
}
