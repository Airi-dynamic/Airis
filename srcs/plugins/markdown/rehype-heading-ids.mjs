/**
 * rehype-heading-ids —— 复刻 Astro 的 rehypeHeadingIds（仅 Markdown，非 MDX）。
 *
 * Astro 在渲染 Markdown 时用 @astrojs/markdown-remark 里的 rehypeHeadingIds
 * 给每个 h1-h6 生成 id，并收集 { depth, slug, text } 目录。CLI 要在独立打包
 * 的 bundle 里复现完全一致的 slug（否则正文锚点与站点对不上），又不能把整个
 * Astro markdown 管线拖进来（根部 import 会连带 ~220KB 且可能引入运行时依赖），
 * 所以这里按同一算法重写最小版本。算法是稳定的公开行为，其产出的 id 由
 * structured-sections-check 的断言直接锁定。
 *
 * 与 Astro 源实现的关键约束一致：
 *   - 每个文档一个 Slugger 实例，重复标题自动加 -1/-2 后缀；
 *   - 只有 text/raw 节点进入标题文本，元素标签剥掉但递归其文本子节点；
 *   - 完整的裸 HTML 元素（<em>、</em>）不计入文本；
 *   - 非 code/pre 上下文里的 `{` 转义成 `${`（Astro 的 MDX 兼容遗留，照抄）；
 *   - slug 末尾的 `-` 剥掉（Astro 默认 experimentalHeadingIdCompat=false）；
 *   - 已有 id 的标题（section 围栏）不重算 slug。
 */
import Slugger from "github-slugger";
import { visit } from "unist-util-visit";

const rawNodeTypes = new Set(["text", "raw"]);
const codeTagNames = new Set(["code", "pre"]);

export function rehypeHeadingIds() {
  return (tree, file) => {
    const headings = [];
    const slugger = new Slugger();

    visit(tree, (node) => {
      if (node.type !== "element" || node.tagName[0] !== "h") return;
      const match = /h([0-6])/.exec(node.tagName);
      if (!match) return;
      const depth = Number.parseInt(match[1], 10);

      let text = "";
      visit(node, (child, _index, parent) => {
        if (child.type === "element" || parent == null) return;
        if (child.type === "raw" && /^\n?<.*>\n?$/.test(child.value)) return;
        if (rawNodeTypes.has(child.type)) {
          text += codeTagNames.has(parent.tagName) ? child.value : child.value.replace(/\{/g, "${");
        }
      });

      node.properties = node.properties || {};
      if (typeof node.properties.id !== "string") {
        let slug = slugger.slug(text);
        if (slug.endsWith("-")) slug = slug.slice(0, -1);
        node.properties.id = slug;
      }
      const number = node.properties.dataOutlineNumber;
      headings.push({
        depth,
        slug: node.properties.id,
        text,
        ...(typeof number === "string" ? { number } : {}),
      });
    });

    file.data.astro ??= {};
    file.data.astro.headings = headings;
  };
}
