import { resolvePublicConfig } from "./config/public-config.mjs";
import { configureBuildPerformance, resolveAuditPerformance } from "./build-performance.mjs";
import { isCollectionId } from "./config/collection-id.mjs";
import { validateCollectionExclusions } from "./config/collection-selection.mjs";
import { validateResources } from "../compiler/execution/resources/resource-config.mjs";
import {
  countSettingsDiagnostics,
  loadProjectConfig as loadProjectYaml,
  PROJECT_CONFIG_NAME,
  sourceRegistry,
  readVersionState,
} from "./config-runtime.mjs";
import { resolvePortalIdentity, identityLabels } from "./portal/portal-identity.mjs";

const CONFIG_NAME = PROJECT_CONFIG_NAME;
export { projectRootPath, projectConfigPath } from "./project-location.mjs";
import { projectRootPath } from "./project-location.mjs";

const isNonEmptyString = (value) => typeof value === "string" && value.trim().length > 0;

export { isCollectionId };

/**
 * 校验会影响路径、构建和发布的核心配置。这里只检查跨入口必须共享的契约，
 * 不锁定具体部署值，让 project.yaml 仍可作为真正的单点配置。
 */
export function validateProjectConfig(config) {
  const errors = [];
  errors.push(...validateResources(config?.build?.resources));
  try {
    resolvePublicConfig(config);
  } catch (error) {
    errors.push(error.message);
  }
  const requireString = (dotted, value) => {
    if (!isNonEmptyString(value)) errors.push(`${dotted} 必须是非空字符串`);
  };
  /** 顶栏标签：由 config-loader 从 portal.brand/repository/revision 算出，历史入口可省略，其他标签均可为空串。 */
  const checkIdentity = (dotted, labels) => {
    if (!labels || Array.isArray(labels) || typeof labels !== "object") {
      errors.push(`${dotted} 必须是对象`);
      return;
    }
    for (const field of Object.keys(labels))
      if (!["brandName", "brandUrl", "originTag", "historyUrl", "liveRevision"].includes(field))
        errors.push(`${dotted}.${field} 是未知字段`);
    if (labels.historyUrl !== undefined && typeof labels.historyUrl !== "string")
      errors.push(`${dotted}.historyUrl 必须是字符串`);
    if (labels.liveRevision !== undefined && labels.liveRevision !== true)
      errors.push(`${dotted}.liveRevision 只能是 true`);
    for (const field of ["brandName", "brandUrl", "originTag"])
      if (typeof labels[field] !== "string") errors.push(`${dotted}.${field} 必须是字符串`);
  };

  for (const section of ["s3", "site", "collections", "build", "audits", "counts"]) {
    const value = config?.[section];
    // 数组也是 object，但没有任何一个分组该是数组；Python 侧用 isinstance(dict)，这里对齐。
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      errors.push(`缺少顶层分组: ${section}`);
    }
  }

  requireString("s3.endpoint", config?.s3?.endpoint);
  requireString("s3.bucket", config?.s3?.bucket);
  requireString("site.srcRoot", config?.site?.srcRoot);
  requireString("site.distRoot", config?.site?.distRoot);
  requireString("site.buildCacheDir", config?.site?.buildCacheDir);
  requireString("site.indexFile", config?.site?.indexFile);
  requireString("site.releaseFile", config?.site?.releaseFile);
  requireString("site.portal.output", config?.site?.portal?.output);
  requireString("site.portal.version", config?.site?.portal?.version);
  requireString("site.portal.release", config?.site?.portal?.release);
  requireString("site.themeStorageKey", config?.site?.themeStorageKey);
  requireString("site.sourceDigestMeta", config?.site?.sourceDigestMeta);
  requireString("site.clientArtifacts.dir", config?.site?.clientArtifacts?.dir);
  requireString("site.clientArtifacts.app", config?.site?.clientArtifacts?.app);
  requireString("site.clientArtifacts.portal", config?.site?.clientArtifacts?.portal);
  requireString("site.clientArtifacts.diagram", config?.site?.clientArtifacts?.diagram);
  requireString("site.cacheDir.dev", config?.site?.cacheDir?.dev);
  requireString("site.cacheDir.check", config?.site?.cacheDir?.check);
  requireString("site.cacheDir.prod", config?.site?.cacheDir?.prod);
  requireString("build.nodeVersion", config?.build?.nodeVersion);

  const portal = config?.site?.portal;
  const seenCollections = new Set();
  if (portal && (Array.isArray(portal) || typeof portal !== "object")) {
    errors.push("site.portal 必须是对象");
  } else if (portal) {
    for (const field of Object.keys(portal)) {
      if (
        ![
          "version",
          "release",
          "brand",
          "repository",
          "identity",
          "identities",
          "output",
          "intro",
          "systems",
        ].includes(field)
      ) {
        errors.push(`site.portal.${field} 是未知字段`);
      }
    }
    const htmlEntry = (value) => typeof value === "string" && /^[\w-]+\.html$/u.test(value);
    if (portal.output !== undefined && !htmlEntry(portal.output)) {
      errors.push("site.portal.output 必须是站点根目录的 HTML 文件名");
    }
    /* identity/identities 是加载器按配置算出的顶栏标签，不是人写的字段：
       这里只校验形状，写错的地方在 config-loader 里已经带文件行号报过了。 */
    checkIdentity("site.portal.identity", portal.identity);
    if (portal.identities !== undefined) {
      if (!portal.identities || Array.isArray(portal.identities) || typeof portal.identities !== "object") {
        errors.push("site.portal.identities 必须是对象");
      } else {
        for (const [id, labels] of Object.entries(portal.identities))
          checkIdentity(`site.portal.identities.${id}`, labels);
      }
    }
    const intro = portal.intro;
    if (intro !== undefined && (!intro || Array.isArray(intro) || typeof intro !== "object")) {
      errors.push("site.portal.intro 必须是对象");
    } else if (intro) {
      for (const field of ["source", "output", "title"])
        requireString(`site.portal.intro.${field}`, intro[field]);
      for (const field of Object.keys(intro)) {
        if (!["source", "output", "title"].includes(field))
          errors.push(`site.portal.intro.${field} 是未知字段`);
      }
      if (
        intro.source !== undefined &&
        (!isNonEmptyString(intro.source) ||
          !intro.source.endsWith(".md") ||
          intro.source.split(/[\\/]/u).some((part) => !part || part === "." || part === ".."))
      ) {
        errors.push("site.portal.intro.source 必须是相对于 docs 根目录的 Markdown 路径");
      }
      if (intro.output !== undefined && !htmlEntry(intro.output))
        errors.push("site.portal.intro.output 必须是站点根目录的 HTML 文件名");
      if (intro.output === portal.output) errors.push("门户与介绍页需要各自的输出路径");
    }
    if (!Array.isArray(portal.systems) || (portal.systems.length === 0 && !portal.intro)) {
      errors.push("site.portal.systems 必须是非空数组");
    } else {
      portal.systems.forEach((system, index) => {
        const key = `site.portal.systems[${index}]`;
        if (!system || Array.isArray(system) || typeof system !== "object") {
          errors.push(`${key} 必须是对象`);
          return;
        }
        for (const field of Object.keys(system)) {
          if (!["collection", "entry", "title"].includes(field)) errors.push(`${key}.${field} 是未知字段`);
        }
        for (const field of ["collection", "entry", "title"]) requireString(`${key}.${field}`, system[field]);
        if (isNonEmptyString(system.collection)) {
          if (!isCollectionId(system.collection))
            errors.push(`${key}.collection 必须是 docs 下的集合目录路径`);
          else if (seenCollections.has(system.collection))
            errors.push(`${key}.collection 重复: ${system.collection}`);
          else seenCollections.add(system.collection);
        }
        if (
          isNonEmptyString(system.entry) &&
          (!system.entry.endsWith(".md") ||
            system.entry.split(/[\\/]/u).some((part) => !part || part === "." || part === ".."))
        ) {
          errors.push(`${key}.entry 必须是相对于集合目录的 Markdown 路径`);
        }
      });
    }
  }

  // 根配置只保存站点级发布设置；集合是否发布由各自配置声明。
  const publish = config?.site?.publish;
  if (!publish || Array.isArray(publish) || typeof publish !== "object") {
    errors.push("site.publish 必须是对象");
  } else {
    for (const field of Object.keys(publish)) {
      if (!["portal", "preservePrefixes"].includes(field)) errors.push(`site.publish.${field} 是未知字段`);
    }
    if (typeof publish.portal !== "boolean") errors.push("site.publish.portal 必须是 boolean");
    /* preservePrefixes 保留的是远端**一级**前缀（如 downloads），与集合 id 不是一回事；
       集合的发布策略由各自 collection.yaml 的 publish 字段声明。 */
    const prefixName = (name) => isNonEmptyString(name) && !/[/\\]/u.test(name) && !name.startsWith(".");
    for (const [key, names, valid, message] of [
      [
        "preservePrefixes",
        publish.preservePrefixes,
        prefixName,
        "site.publish.preservePrefixes 必须是远端一级名字数组",
      ],
    ]) {
      if (!Array.isArray(names) || names.some((name) => !valid(name))) {
        errors.push(message);
        continue;
      }
      if (new Set(names).size !== names.length) errors.push(`site.publish.${key} 不得重复`);
    }
  }

  requireString("collections.defaultBranch", config?.collections?.defaultBranch);
  try {
    validateCollectionExclusions(config?.collections?.excludeDefault);
  } catch (error) {
    errors.push(error.message);
  }
  const abbrevLen = config?.collections?.commitAbbrevLen;
  if (!Number.isInteger(abbrevLen) || abbrevLen < 1 || abbrevLen > 40) {
    errors.push("collections.commitAbbrevLen 必须是 1–40 的整数");
  }

  const credentials = config?.s3?.credentials;
  if (!Array.isArray(credentials?.accessKeyEnvVars) || credentials.accessKeyEnvVars.length === 0) {
    errors.push("s3.credentials.accessKeyEnvVars 必须是非空数组");
  }
  if (!Array.isArray(credentials?.secretKeyEnvVars) || credentials.secretKeyEnvVars.length === 0) {
    errors.push("s3.credentials.secretKeyEnvVars 必须是非空数组");
  }
  if (!Array.isArray(config?.audits?.viewports) || config.audits.viewports.length === 0) {
    errors.push("audits.viewports 必须是非空数组");
  }
  if (!Array.isArray(config?.audits?.themes) || config.audits.themes.length === 0) {
    errors.push("audits.themes 必须是非空数组");
  }
  for (const field of Object.keys(config?.audits ?? {})) {
    if (!["themes", "viewports", "excludeDefault", "coverage", "performance"].includes(field)) {
      errors.push(`audits.${field} 是未知字段`);
    }
  }
  if (!Array.isArray(config?.audits?.excludeDefault)) {
    errors.push("audits.excludeDefault 必须是数组");
  }
  const coverage = config?.audits?.coverage;
  if (!coverage || Array.isArray(coverage) || typeof coverage !== "object") {
    errors.push("audits.coverage 必须是对象");
  } else {
    const coverageFields = [
      "ignoreDirectories",
      "nonSourceLanguages",
      "externalSourcePrefixes",
      "maxGlobExpansions",
      "omissionTokens",
      "comparison",
      "report",
    ];
    for (const field of Object.keys(coverage)) {
      if (!coverageFields.includes(field)) errors.push(`audits.coverage.${field} 是未知字段`);
    }
    for (const field of [
      "ignoreDirectories",
      "nonSourceLanguages",
      "externalSourcePrefixes",
      "omissionTokens",
    ]) {
      if (!Array.isArray(coverage[field]) || coverage[field].some((value) => !isNonEmptyString(value))) {
        errors.push(`audits.coverage.${field} 必须是非空字符串数组`);
      }
    }
    if (!Number.isInteger(coverage.maxGlobExpansions) || coverage.maxGlobExpansions < 1) {
      errors.push("audits.coverage.maxGlobExpansions 必须是正整数");
    }
    const comparisonFields = [
      "ignoreIndentation",
      "ignoreTrailingWhitespace",
      "allowAppendedComments",
      "preserveSourceComments",
      "allowExtraCommentLines",
    ];
    if (
      !coverage.comparison ||
      Array.isArray(coverage.comparison) ||
      typeof coverage.comparison !== "object"
    ) {
      errors.push("audits.coverage.comparison 必须是对象");
    } else {
      for (const field of Object.keys(coverage.comparison)) {
        if (!comparisonFields.includes(field)) errors.push(`audits.coverage.comparison.${field} 是未知字段`);
      }
      for (const field of comparisonFields) {
        if (typeof coverage.comparison[field] !== "boolean")
          errors.push(`audits.coverage.comparison.${field} 必须是 boolean`);
      }
    }
    const reportFields = ["rangesPerRow", "contextsPerRow", "summaryIssueLimit", "bridgeBlankLines"];
    if (!coverage.report || Array.isArray(coverage.report) || typeof coverage.report !== "object") {
      errors.push("audits.coverage.report 必须是对象");
    } else {
      for (const field of Object.keys(coverage.report)) {
        if (!reportFields.includes(field)) errors.push(`audits.coverage.report.${field} 是未知字段`);
      }
      for (const field of reportFields.filter((field) => field !== "bridgeBlankLines")) {
        if (!Number.isInteger(coverage.report[field]) || coverage.report[field] < 1)
          errors.push(`audits.coverage.report.${field} 必须是正整数`);
      }
      if (typeof coverage.report.bridgeBlankLines !== "boolean")
        errors.push("audits.coverage.report.bridgeBlankLines 必须是 boolean");
    }
  }

  if (config?.counts && typeof config.counts === "object" && !Array.isArray(config.counts))
    errors.push(...countSettingsDiagnostics(config.counts));

  const explicitBase = config?.site?.base;
  if (explicitBase !== undefined && (!isNonEmptyString(explicitBase) || /[?#]/.test(explicitBase))) {
    errors.push("site.base 必须是非空 URL 路径且不能包含查询串或片段");
  }
  if (isNonEmptyString(config?.s3?.endpoint)) {
    try {
      new URL(config.s3.endpoint);
    } catch {
      errors.push("s3.endpoint 必须是绝对 URL");
    }
  }
  return errors;
}

function loadProjectConfig() {
  const config = loadProjectYaml(projectRootPath);
  const errors = validateProjectConfig(config);
  if (errors.length > 0) {
    throw new Error(`${CONFIG_NAME} 无效:\n- ${errors.join("\n- ")}`);
  }
  Object.assign(config, resolvePublicConfig(config));
  config.build.performance = configureBuildPerformance(config.build.performance);
  config.audits.performance = resolveAuditPerformance(config.audits.performance);
  return config;
}

export const projectConfig = loadProjectConfig();

/** 顶栏身份的空值：绝不会渲染出来的兜底，只为「配置缺项」时不抛在渲染里。 */
const NO_IDENTITY = { brandName: "", brandUrl: "", originTag: "" };

/**
 * 某一页的顶栏身份：集合自己声明的优先，其余（介绍页、没有 portal 的测试集合）
 * 用站点默认那份。标签由 config-loader 在配置期算好，这里只做一次查表 ——
 * Astro 与编译器两条渲染路径都调它，格式因此只有一处实现。
 */
export function identityFor(collection, config) {
  const portal = projectConfig.site?.portal;
  if (!portal) return NO_IDENTITY;
  // Default portal discovery deliberately skips paused collections. An
  // explicitly compiled one must keep its own repository identity, rather
  // than inheriting the docs repository's brand/commit as a silent fallback.
  if (!portal.identities?.[collection] && config?.portal) {
    const resolved = resolvePortalIdentity({
      ...config.portal,
      sources: config.projectSources ?? [],
      registry: sourceRegistry(projectRootPath),
      projectRepository: portal.repository,
      projectHead: readVersionState(projectRootPath).head,
    });
    if (resolved.errors.length) throw Error(`${collection}: ${resolved.errors.join("; ")}`);
    return identityLabels(resolved.identity, projectConfig.collections?.commitAbbrevLen);
  }
  return portal.identities?.[collection] ?? portal.identity ?? NO_IDENTITY;
}

/** URL 前缀（含前导 /）。默认派生自 s3.bucket；显式 site.base 覆盖时优先生效。 */
export function siteBase() {
  const explicit = projectConfig.site?.base;
  if (explicit) return explicit.startsWith("/") ? explicit : `/${explicit}`;
  return `/${projectConfig.s3.bucket}`;
}
