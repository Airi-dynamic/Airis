import { formatFence } from "../../render/code/comment-format.mjs";

/**
 * 渲染期对齐代码围栏的行尾注释列。
 *
 * 作者写的围栏文本原样保留：这里只改即将交给高亮与输出的那一份 `code` 节点
 * 值，Markdown 正文、源码摘要、逐行说明门禁看到的都还是作者原文。因此无论
 * 文档里注释前留了几个空格，渲染结果都落在同一列，源码不需要预格式化。
 *
 * 语言与注释语法的判断在 `render/code/comment-format.mjs`，真源是
 * `scripts/authoring/comments/code-comment-syntax.mjs`：未登记的语言（DSL 围栏、未知语言）与
 * 行尾 marker 属于数据的语言都不会被改写。
 */
export default function remarkAlignComments() {
  return (tree) => {
    const pending = [tree];
    while (pending.length) {
      const node = pending.pop();
      // Source proofs and quality admission consume the author tree before this
      // display pass. Traverse Context code too: its rendered text is also the
      // Monaco model and the input to proven excerpt coordinate mapping.
      if (node.type === "code" && node.value) {
        const info = [node.lang, node.meta].filter(Boolean).join(" ");
        node.value = formatFence(node.value, info);
      }
      pending.push(...(node.children ?? []));
    }
  };
}
