/**
 * Discover document collections from the docs tree.
 *
 * A directory that directly contains Markdown is a collection. Its id is the
 * path relative to docs — `team/main`, `test/dsl` — and that one string is
 * simultaneously the Astro collection name, the glob base, the dist directory,
 * the URL prefix, the portal's collection key and the search-index namespace.
 * Nesting is expressed by the directory tree alone; there is no registry and no
 * main/test allow-list.
 *
 * Collections may not nest inside one another: the outer collection's `**\/*.md`
 * glob would swallow the inner one and its documents would surface under a
 * path-shaped id. That is rejected rather than resolved by a rule nobody
 * remembers. Correspondingly a document id never contains a slash.
 *
 * The site portal is a fixed build product and has no Markdown source document.
 */
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { COLLECTION_CONFIG_NAME, loadCollectionConfig } from "../../config-runtime.mjs";
import { validateCollectionRevisions } from "../../document-revisions.mjs";
import { projectConfig, projectRootPath } from "../../project-config.mjs";
import { selectCollections } from "../../config/collection-selection.mjs";
import { frozenDependencyDirectory } from "../../../compiler/command/host/frozen-dependency-directories.mjs";
import { discoverCollections, collectionNames } from "../../page/document-catalog.mjs";

export { COLLECTION_CONFIG_NAME };

/** 产物管线：`document` 走 Astro，`review` 走 review 渲染器（评审报告形态）。 */
export const PIPELINES = ["document", "review"];

// Astro bundles getStaticPaths into dist before executing it, so import.meta.url
// may no longer point at srcs/scripts. Prefer the source-relative location when
// this module is run directly, and fall back to the build working directory.
const srcRootEnv = projectConfig.build.env.sourceRoot;
const configuredSourceRoot = process.env[srcRootEnv] ? path.resolve(process.env[srcRootEnv]) : null;
const sourceCandidates = [
  configuredSourceRoot,
  path.resolve(projectRootPath, projectConfig.site.srcRoot),
].filter((candidate) => candidate !== null);

function isDocumentSourceRoot(directory) {
  return (
    existsSync(directory) &&
    readdirSync(directory, { withFileTypes: true }).some(
      (entry) =>
        (entry.isDirectory() ||
          (entry.isSymbolicLink() && frozenDependencyDirectory(path.join(directory, entry.name)))) &&
        discoverCollections(path.join(directory), projectRootPath).length > 0,
    )
  );
}

export const defaultSourceRoot =
  sourceCandidates.find((candidate) => isDocumentSourceRoot(candidate)) ?? sourceCandidates[0];

/** 直接位于该目录下的 Markdown 文件（不含点号前缀的辅助目录）。 */
export function collectionDocuments(directory, { inventory } = {}) {
  return collectionNames(directory, { inventory });
}

/** 判据只有这一条：目录里直接躺着 Markdown 就是集合。 */
function assertNotNested(ids) {
  for (const outer of ids) {
    for (const inner of ids) {
      if (inner !== outer && inner.startsWith(`${outer}/`)) {
        throw new Error(`集合不能嵌套: ${inner} 位于 ${outer} 内，${outer} 的 **/*.md 会连它的文档一起收走`);
      }
    }
  }
}

export function discoverSourceCollections(
  sourceRoot = defaultSourceRoot,
  {
    includeExcluded = false,
    explicit = [],
    excluded = projectConfig.collections?.excludeDefault ?? [],
    inventory,
  } = {},
) {
  if (!existsSync(sourceRoot)) return [];
  const found = [];
  if (inventory) found.push(...inventory.collections(sourceRoot));
  else
    found.push(
      ...discoverCollections(sourceRoot, projectRootPath).map((directory) =>
        path.relative(sourceRoot, directory).split(path.sep).join("/"),
      ),
    );
  const ids = found.sort((a, b) => a.localeCompare(b));
  const selected = includeExcluded
    ? ids
    : selectCollections(ids, { excluded, explicit }).filter(
        (id) =>
          (() => {
            const config = loadCollectionConfig(path.join(sourceRoot, id));
            return (
              config.mode !== "off" ||
              Object.values(config.documentSettings ?? {}).some((rule) => rule.mode && rule.mode !== "off")
            );
          })() || explicit.some((prefix) => id === prefix || id.startsWith(prefix + "/")),
      );
  assertNotNested(selected);
  return selected;
}

export function collectionRoot(sourceRoot, id) {
  return path.join(sourceRoot, id);
}

export function collectionEntry(sourceRoot, id, entry) {
  return path.join(sourceRoot, id, entry);
}

/** 集合 id 的层数；也是产物目录相对 dist 的深度。 */
export function collectionDepth(id) {
  return id.split("/").filter(Boolean).length;
}

/* 快照只收 Markdown —— 那是产物正文逐字节的唯一来源；collection.yaml 不是文档，
   描述的是「这个集合怎么产出」，于是留在真实 docs 里。构建环境因此另给一份配置根，
   缺省时与 Markdown 同根（单元测试直接传临时目录即属此列）。 */
const canonicalRootEnv = projectConfig.build.env.canonicalSourceRoot;
const configuredConfigRoot = process.env[canonicalRootEnv]
  ? path.resolve(process.env[canonicalRootEnv])
  : null;

/** 集合的规范化配置；未声明时使用本地文档集合默认值。 */
export function collectionConfig(sourceRoot, id) {
  const file = collectionEntry(sourceRoot, id, COLLECTION_CONFIG_NAME);

  let config;
  try {
    config = loadCollectionConfig(path.dirname(file));
  } catch (error) {
    throw new Error(`集合配置无法解析: ${id}/${COLLECTION_CONFIG_NAME}: ${error.message}`, { cause: error });
  }
  const errors = validateCollectionRevisions(config, projectConfig.collections?.defaultBranch ?? "master", {
    requireSourceBaseline: true,
  });
  if (typeof config.publish !== "boolean") errors.push("publish 必须明确为 boolean");
  if (!["off", "optional", "required"].includes(config.symbols))
    errors.push("symbols 必须明确为 off、optional 或 required");
  if (config.pipeline === "review" && config.symbols !== "off")
    errors.push("review 管线的 symbols 必须为 off");
  if (errors.length) throw new Error(`集合配置无效: ${id}/${COLLECTION_CONFIG_NAME}: ${errors.join("; ")}`);
  return config;
}

/** 集合的产物管线。 */
export function collectionPipeline(sourceRoot, id, configRoot = configuredConfigRoot ?? sourceRoot) {
  const pipeline = collectionConfig(configRoot, id).pipeline ?? "document";
  if (!PIPELINES.includes(pipeline)) {
    throw new Error(
      `集合 ${id} 的 pipeline 只能是 ${PIPELINES.join("/")}，当前为 ${JSON.stringify(pipeline)}`,
    );
  }
  return pipeline;
}

function withPipeline(sourceRoot, pipeline) {
  return discoverSourceCollections(sourceRoot).filter(
    (id) => collectionPipeline(sourceRoot, id) === pipeline,
  );
}

/** 走 Astro 的文档集合：门户入口、站点搜索、正文摘要校验都只认这一批。 */
export function documentCollections(sourceRoot = defaultSourceRoot) {
  return withPipeline(sourceRoot, "document");
}

function sitePortalConfig() {
  return projectConfig.site.portal;
}

export function validateSitePortalConfig(
  sourceRoot = defaultSourceRoot,
  portal = sitePortalConfig(),
  _sitePublish = projectConfig.site.publish,
) {
  const errors = [];
  const collections = new Set(discoverSourceCollections(sourceRoot));
  const intro = portal.intro;
  if (intro && !existsSync(path.join(sourceRoot, intro.source))) {
    errors.push(`独立介绍页源文档不存在: ${intro.source}`);
  }
  for (const system of portal.systems) {
    if (!collections.has(system.collection)) {
      errors.push(`入口引用了不存在的集合: ${system.collection}`);
      continue;
    }
    const entry = collectionEntry(sourceRoot, system.collection, system.entry);
    if (!existsSync(entry)) {
      errors.push(`入口引用的文档不存在: ${system.collection}/${system.entry}`);
    }
    try {
      collectionConfig(sourceRoot, system.collection);
    } catch (error) {
      errors.push(error.message);
    }
  }
  return errors;
}

export function assertSitePortalConfig(sourceRoot = defaultSourceRoot, portal = sitePortalConfig()) {
  const errors = validateSitePortalConfig(sourceRoot, portal);
  if (errors.length) throw new Error(`站点入口配置无效:\n- ${errors.join("\n- ")}`);
  return portal;
}
