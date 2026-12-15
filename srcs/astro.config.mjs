import { wargamesVitePlugin } from "./scripts/page/browser/wargames-runtime.mjs";
import { defineConfig } from "astro/config";
import { readerRemarkPlugins, readerRehypePlugins } from "./scripts/markdown/markdown-pipeline.mjs";
import remarkCjkText from "./plugins/markdown/remark-cjk-text.mjs";
import { readerFootnotes } from "./plugins/markdown/reader-footnotes.mjs";
import { lowerMarkdownTable } from "./plugins/figures/structure/matrix-render.mjs";
import { infoMdVitePlugin } from "./scripts/page/browser/info-md-runtime.mjs";
import react from "@astrojs/react";
import { sourceMaintenanceVitePlugin } from "./scripts/authoring/source/source-maintenance-runtime.mjs";

import { documentRevisionOptions, assertRevisionEntries } from "./scripts/document-revisions.mjs";
import { diagramAssetsPlugin } from "./scripts/page/browser/diagram-runtime-bundle.mjs";
import { projectConfig, siteBase, projectRootPath } from "./scripts/project-config.mjs";
import path from "node:path";
import { resolvePublicConfig } from "./scripts/config/public-config.mjs";

const cacheScopeEnv = projectConfig.build.env.cacheScope;
const cacheScope = process.env[cacheScopeEnv];
const revisionOptions = documentRevisionOptions(
  projectConfig,
  projectRootPath,
  process.env[projectConfig.build.env.sourceRoot],
);
assertRevisionEntries(revisionOptions);
// 部署前缀：{endpoint}/{bucket}/（path-style S3）。集合 id（src/ 下相对路径）
// 即 URL 与 bucket 前缀的同一段：docs/team/main → /airi-docs/team/main/…，上传时
// 前缀 = 集合名，多级目录对应多级前缀。base 只指到 bucket 根（派生自
// s3.bucket，见 scripts/project-config.mjs）。本地预览时资源同样挂在该前缀下，
// dev server 会自动处理。
export default defineConfig({
  base: siteBase(),
  // Use the same output root as postbuild, indexing, validation and publication.
  outDir: path.resolve(projectRootPath, projectConfig.site.distRoot),
  // Dev reads the live canonical source; checks and builds use separate stable
  // snapshots and stores. Switching commands cannot invalidate another mode's
  // content/Shiki identity or report a replaced inode as a duplicate document.
  cacheDir: path.resolve(
    projectRootPath,
    cacheScope === "dev"
      ? projectConfig.site.cacheDir.dev
      : cacheScope === "check"
        ? projectConfig.site.cacheDir.check
        : projectConfig.site.cacheDir.prod,
  ),
  integrations: [react()],
  build: {
    format: "file", // dist/<集合>/<id>.html；上传时前缀 = <集合>
    inlineStylesheets: "always", // 单文件产物：CSS 全部内联进 <style>
  },
  vite: {
    define: {
      __AIRI_PUBLIC_CONFIG__: JSON.stringify(resolvePublicConfig(projectConfig)),
      __AIRI_CPP_COMMENT_FORMATS__: JSON.stringify(projectConfig.formats.cppComments),
      __AIRI_DOC_INDEX_FILE__: JSON.stringify(projectConfig.site.indexFile),
      __AIRI_DOC_THEME_STORAGE_KEY__: JSON.stringify(projectConfig.site.themeStorageKey),
    },
    plugins: [sourceMaintenanceVitePlugin(), diagramAssetsPlugin(), infoMdVitePlugin(), wargamesVitePlugin()],
  },
  markdown: {
    // smartypants 把 ASCII 引号/破折号转成排版字符，对以中文 + 代码为主的技术文档
    // 既无用又耗时（每页要过一遍 retext/parse-latin），直接关掉。
    smartypants: false,
    remarkPlugins: [
      remarkCjkText,
      ...readerRemarkPlugins({
        enforceComments: true,
        images: {
          snapshotRoot: process.env[projectConfig.build.env.sourceRoot],
          canonicalRoot: process.env[projectConfig.build.env.canonicalSourceRoot],
        },
      }),
    ],
    remarkRehype: { ...readerFootnotes, handlers: { table: lowerMarkdownTable } },
    syntaxHighlight: false,
    rehypePlugins: readerRehypePlugins(),
  },
});
