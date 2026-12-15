import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";
import {
  collectionRoot,
  defaultSourceRoot,
  documentCollections,
} from "../scripts/authoring/source/source-collections.mjs";
import { projectConfig } from "../scripts/project-config.mjs";
import { compactMarkdownLoader } from "./shared/compact-markdown-loader";
import { sourceAwareLoader } from "../scripts/authoring/source/source-aware-loader.mjs";
import { checkMarkdownLoader } from "../scripts/markdown/check-markdown-loader.mjs";
import type { Loader } from "astro/loaders";

/*
 * src 下「直接含 Markdown 的目录」就是文档集合，它的 id 是相对 src 的路径
 * （`team/main`、`playground/framework`），也是编译、侧栏、全文索引与产物目录的唯一事实
 * 来源 —— 归属关系由目录树本身表达，不再用点号编码。集合不嵌套，文档总是直接
 * 位于集合目录内，因此 Astro 集合名可以含 `/` 而文档 id 永不含 `/`。
 * src 根目录的介绍页使用内部内容集合单独编译，不作为任何文档系统的组件或入口。
 * 站点门户仍是构建管线的固定产物。
 * 只注册 pipeline=document 的集合：评审集合由 review 渲染器出报告，不进这里，
 * 否则同一篇文档会有两条互相覆盖的产物路径。
 */
// Check uses the same collections and frontmatter schemas without generating
// source-bound HTML, code palettes or presentation metadata that it cannot use.
const checkDataOnly = process.env[projectConfig.build.env.cacheScope] === "check";
const markdownLoader = (loader: Loader) =>
  checkDataOnly ? checkMarkdownLoader(loader) : sourceAwareLoader(compactMarkdownLoader(loader));

const markdownCollection = (base: string) =>
  defineCollection({
    loader: markdownLoader(
      glob({
        pattern: "**/*.md",
        base,
        generateId: ({ entry }) => entry.replace(/\.md$/, ""),
      }),
    ),
  });

const emptyIntroLoader: Loader = {
  name: "optional-site-intro",
  async load({ store }) {
    store.clear();
  },
};
const introCollection = defineCollection({
  loader: projectConfig.site.portal.intro
    ? markdownLoader(
        glob({
          pattern: projectConfig.site.portal.intro.source,
          base: defaultSourceRoot,
          generateId: () => "intro",
        }),
      )
    : emptyIntroLoader,
});

export const collections = {
  ...Object.fromEntries(
    documentCollections().map((name: string) => [
      name,
      markdownCollection(collectionRoot(defaultSourceRoot, name)),
    ]),
  ),
  airiIntro: introCollection,
};
