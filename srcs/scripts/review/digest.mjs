/**
 * review 侧的 sha256 助手。
 *
 * 单独成模块，是因为它有两个性质完全不同的使用者：渲染路径
 * （astro.config → markdown-pipeline → remark-review-diff → highlight）只取这一个
 * 函数，而 review/manifest.mjs 同时还带着 git 与时钟 —— 那是 CLI 评审阶段
 * prepareManifest 的事，Astro 一次都不碰。让渲染路径从 manifest.mjs 取这个函数，
 * 等于把 node:child_process 与 new Date() 拖进 Astro 的 import 闭包，于是
 * 「Astro 的产物是渲染输入的纯函数」这条快路径前提就只靠「没人恰好调用它们」成立，
 *
 * 摘要本身不再自己实现，改转出 compiler/storage/cache/native-digest.mjs 的那一份；它同样只依赖
 * node:crypto，不破坏上面这条隔离。
 */
import { digest } from "../../compiler/storage/cache/native-digest.mjs";

export { digest };

// Unit content identity is not an occurrence or source-position identity.
// Cross-run model queries also declare the frozen manifest as a dependency.
export const reviewModelKey = (node) =>
  digest(JSON.stringify([node.lang, (node.meta ?? "").trim().toLowerCase(), node.value]));
