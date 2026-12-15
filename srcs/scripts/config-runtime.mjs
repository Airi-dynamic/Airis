import fs from "node:fs";
import { execFileSync } from "node:child_process";
import {
  resourceDirectory,
  resourceDirectories,
  resourceDeclarationFile,
} from "./config/resource-layout.mjs";
import path from "node:path";
import { configError as fail } from "./config/config-error.mjs";
import { readYaml, parseDeclaredYaml } from "./config/yaml-reader.mjs";
export { readYaml } from "./config/yaml-reader.mjs";
import { selectCollections, validateCollectionExclusions } from "./config/collection-selection.mjs";
import { discoverCollections, collectionNames, documentMode } from "./page/document-catalog.mjs";
import { frozenDirectoryAtRoot } from "../compiler/command/host/frozen-dependency-directories.mjs";
import { mergeProjectDefaults, mergeCacheDefaults, mergeCountDefaults } from "./config/project-defaults.mjs";
import { loadPublicDefaults as readPublicDefaults } from "./config/public-defaults.mjs";
import {
  abbreviateRevision,
  identityLabels,
  repositoryPath,
  resolvePortalIdentity,
} from "./portal/portal-identity.mjs";

export const PROJECT_CONFIG_NAME = "project.yaml";
export const COLLECTION_CONFIG_NAME = "collection.yaml";
export const VERSION_CONFIG_NAME = "config/version.yaml";
export const VERSION_STAMP_NAME = "config/version.local.json";

export function only(object, fields, file, owner = "顶层") {
  for (const key of Object.keys(object ?? {}))
    if (!fields.includes(key)) fail(file, `${owner} 未知字段: ${key}`, key);
}

function relative(value, file, owner) {
  if (
    typeof value !== "string" ||
    !value ||
    path.isAbsolute(value) ||
    value.includes("\\") ||
    value.split("/").some((part) => !part || part === "." || part === "..")
  )
    fail(file, `${owner} 必须是安全的相对路径`);
  return value;
}

// 字节预算是可调旋钮，但必须是能当上限用的正整数：0 或负数在 GC 里等价于「每次都清空」，
// 浮点与字符串则会让比较悄悄失真，所以在这里拦掉而不是留给消费者判。
function byteBudget(value, file, owner) {
  if (value === undefined) return value;
  if (!Number.isSafeInteger(value) || value <= 0) fail(file, `${owner} 必须是正整数（字节）`);
  return value;
}

export function identifier(value, file, owner) {
  relative(value, file, owner);
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(value)) fail(file, `${owner} 包含不允许的字符`);
  return value;
}

function exactRevision(value, file, owner) {
  if (typeof value !== "string" || !/^[0-9a-f]{40,64}$/u.test(value))
    fail(file, `${owner} 必须是完整不可变提交号`);
  return value;
}

function pattern(value, file, owner) {
  if (typeof value !== "string" || !value) fail(file, `${owner} 必须是非空字符串`);
  relative(value.replace(/[{}*?]/gu, "x").replace(/\/$/u, "/x"), file, owner);
  return value;
}

export function projectRootFrom(start) {
  let current = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(current, PROJECT_CONFIG_NAME))) return current;
    const parent = path.dirname(current);
    if (parent === current) throw new Error(`从 ${start} 向上找不到 ${PROJECT_CONFIG_NAME}`);
    current = parent;
  }
}

function collectionDirectories(sourceRoot, root) {
  return discoverCollections(sourceRoot, root);
}

function indexResource(root, id) {
  identifier(id, resourceDirectory(root, "dependencies"), "索引资源 id");
  const file = path.join(resourceDirectory(root, "dependencies"), `${id}.yaml`);
  const value = readYaml(file);
  const kind = value.kind ?? "git";
  if (!["git", "local"].includes(kind)) fail(file, "kind 必须是 git 或 local", "kind");
  only(
    value,
    kind === "local"
      ? ["kind", "path", "include", "exclude"]
      : ["kind", "path", "url", "revision", "sparsePaths"],
    file,
  );
  relative(value.path, file, "path");
  if (kind === "local") {
    for (const item of value.include ?? ["**/*"]) pattern(item, file, "include[]");
    for (const item of value.exclude ?? []) pattern(item, file, "exclude[]");
    return {
      kind,
      path: value.path,
      include: value.include ?? ["**/*"],
      ...(value.exclude?.length ? { exclude: value.exclude } : {}),
    };
  }
  exactRevision(value.revision, file, "revision");
  for (const sparse of value.sparsePaths ?? []) relative(sparse, file, "sparsePaths[]");
  return { ...value, kind };
}

function sourceDeclaration(root, reference) {
  const item = typeof reference === "string" ? { id: reference } : reference;
  only(item, ["id", "dependencies", "revision", "indexing"], "collection.yaml", "sources[]");
  identifier(item.id, "collection.yaml", "sources[].id");
  if (item.indexing !== undefined && item.indexing !== "off")
    fail("collection.yaml", "sources[].indexing 只能声明 off", "sources[].indexing");
  const file = resourceDeclarationFile(root, "sources", item.id);
  const source = readYaml(file);
  const kind = source.kind ?? "git";
  if (!["git", "local"].includes(kind)) fail(file, "kind 必须是 git 或 local", "kind");
  only(
    source,
    kind === "local"
      ? ["kind", "path", "include", "exclude", "dependencies", "moduleBindings"]
      : ["kind", "path", "url", "branch", "checkout", "commits", "bundle", "dependencies", "moduleBindings"],
    file,
  );
  relative(source.path, file, "path");
  if (kind === "local") {
    for (const item of source.include ?? ["**/*"]) pattern(item, file, "include[]");
    for (const item of source.exclude ?? []) pattern(item, file, "exclude[]");
    const absolute = path.resolve(root, source.path);
    if (absolute !== root && !absolute.startsWith(root + path.sep))
      fail(file, "local path 越出项目根目录", "path");
  } else {
    exactRevision(source.checkout, file, "checkout");
    if (!Array.isArray(source.commits) || !source.commits.length)
      fail(file, "commits 必须列出至少一个完整提交号");
    for (const commit of source.commits) exactRevision(commit, file, "commits[]");
    if (source.bundle !== undefined) {
      only(source.bundle, ["path", "sha256"], file, "bundle");
      relative(source.bundle.path, file, "bundle.path");
      if (
        !source.bundle.path.startsWith("assets/source-bundles/") ||
        !source.bundle.path.endsWith(".bundle") ||
        !/^[0-9a-f]{64}$/u.test(source.bundle.sha256 ?? "")
      )
        fail(file, "bundle 必须包含受控资源路径与完整 SHA-256", "bundle");
    }
  }
  const compose = (usage) => {
    only(
      usage,
      ["id", "mount", "gitlink", "historicallyEquivalent", "reason", "dependencies"],
      file,
      "dependencies[]",
    );
    identifier(usage.id, file, "dependencies[].id");
    if (usage.mount !== undefined) relative(usage.mount, file, "dependencies[].mount");
    if (usage.gitlink !== undefined) exactRevision(usage.gitlink, file, "dependencies[].gitlink");
    return {
      ...indexResource(root, usage.id),
      ...(usage.mount === undefined ? {} : { mount: usage.mount }),
      ...(usage.gitlink === undefined ? {} : { gitlink: usage.gitlink }),
      ...(usage.historicallyEquivalent === undefined
        ? {}
        : { historicallyEquivalent: usage.historicallyEquivalent }),
      ...(usage.reason === undefined ? {} : { reason: usage.reason }),
      ...(usage.dependencies?.length ? { dependencies: usage.dependencies.map(compose) } : {}),
    };
  };
  const dependencies = item.dependencies === false ? [] : (source.dependencies ?? []).map(compose);
  return {
    id: item.id,
    ...(item.indexing === "off" ? { indexing: "off" } : {}),
    ...(item.revision ? { revision: exactRevision(item.revision, file, "sources[].revision") } : {}),
    kind,
    path: source.path,
    ...(kind === "local"
      ? {
          include: source.include ?? ["**/*"],
          ...(source.exclude?.length ? { exclude: source.exclude } : {}),
        }
      : {
          url: source.url,
          branch: source.branch,
          checkout: source.checkout,
          commits: source.commits,
          ...(source.bundle ? { bundle: source.bundle } : {}),
        }),
    ...(dependencies.length ? { dependencies } : {}),
    ...(item.dependencies !== false && source.moduleBindings
      ? { moduleBindings: source.moduleBindings }
      : {}),
  };
}

function collectionRevisions(directory, collection, sources) {
  const remote = sources.filter((source) => source.kind !== "local");
  if (!remote.length) return {};
  if (sources.length === 1)
    return {
      revisions: collectionNames(directory)
        .filter((name) => collection.documents?.[name]?.sources?.length !== 0)
        .map((entry) => ({
          entry,
          commit:
            collection.documents?.[entry]?.preSourceRevisions?.[remote[0].id] ??
            remote[0].revision ??
            remote[0].checkout,
          ...(remote[0].branch ? { branch: remote[0].branch } : {}),
        })),
    };
  const repositories = remote.map((source) => ({
    id: source.id,
    path: source.path,
    commit: source.revision ?? source.checkout,
    branch: source.branch,
  }));
  const names = collectionNames(directory);
  const localIds = new Set(sources.filter((source) => source.kind === "local").map((source) => source.id));
  const selected = (name) =>
    collection.documents?.[name]?.sources?.filter((id) => !localIds.has(id)) ??
    remote.map((source) => source.id);
  return {
    repositories,
    revisions: names
      .map((entry) => ({ entry, repositories: selected(entry) }))
      .filter((record) => record.repositories.length),
  };
}

function normalizeDocument(rule, file) {
  only(
    rule,
    ["match", "evaluate", "pending", "sections", "sourceBase", "sourceAliases", "reason"],
    file,
    "documents[]",
  );
  if (!Array.isArray(rule.match) || !rule.match.length) fail(file, "documents[].match 必须是非空数组");
  for (const item of rule.match) pattern(item, file, "documents[].match[]");
  if (rule.sourceBase !== undefined && rule.sourceBase !== ".")
    relative(rule.sourceBase, file, "documents[].sourceBase");
  for (const [source, alias] of Object.entries(rule.sourceAliases ?? {})) {
    relative(source, file, "documents[].sourceAliases 键");
    relative(alias, file, "documents[].sourceAliases 值");
  }
  return {
    match: rule.match,
    evaluate: rule.evaluate,
    ...(rule.pending === undefined ? {} : { pending: rule.pending }),
    ...(rule.sections === undefined ? {} : { coverageSections: rule.sections.map(String) }),
    ...(rule.sourceBase === undefined ? {} : { sourceBase: rule.sourceBase }),
    ...(rule.sourceAliases === undefined ? {} : { sourceAliases: rule.sourceAliases }),
    reason: rule.reason,
  };
}

function loadCoverage(directory) {
  const coverage = path.join(directory, "coverage");
  if (!fs.existsSync(coverage)) return { documents: [], targets: [] };
  const documents = [];
  const targets = [];
  for (const entry of fs
    .readdirSync(coverage, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith(".yaml")) continue;
    const file = path.join(coverage, entry.name);
    const value = readYaml(file);
    if (entry.name === "excluded.yaml") {
      only(value, ["documents"], file);
      documents.push(...(value.documents ?? []).map((rule) => normalizeDocument(rule, file)));
      continue;
    }
    only(value, ["description", "pending", "documents", "include", "exclude"], file);
    if (!Array.isArray(value.include) || !value.include.length)
      fail(file, "include 必须是非空数组", "include");
    for (const item of value.include) pattern(item, file, "include[]");
    for (const exclusion of value.exclude ?? []) {
      only(exclusion, ["match", "reason"], file, "exclude[]");
      if (!Array.isArray(exclusion.match) || !exclusion.match.length || !exclusion.reason?.trim())
        fail(file, "exclude[] 必须包含 match 和 reason", "exclude");
      for (const item of exclusion.match) pattern(item, file, "exclude[].match[]");
    }
    const rules = (value.documents ?? []).map((rule) => normalizeDocument(rule, file));
    documents.push(...rules);
    targets.push({
      id: entry.name.slice(0, -5),
      description: value.description,
      ...(value.pending === undefined ? {} : { pending: value.pending }),
      documents: rules.flatMap((rule) => rule.match),
      include: value.include,
      ...(value.exclude === undefined ? {} : { exclude: value.exclude }),
    });
  }
  return { documents, targets };
}

function normalizeNavigation(value, file) {
  if (value === undefined) return undefined;
  only(value, ["documents"], file, "navigation");
  if (!Array.isArray(value.documents)) fail(file, "navigation.documents 必须是数组");
  return {
    documents: value.documents.map((rule) => {
      only(rule, ["match", "sourceScopes"], file, "navigation.documents[]");
      if (
        !Array.isArray(rule.match) ||
        !rule.match.length ||
        !Array.isArray(rule.sourceScopes) ||
        !rule.sourceScopes.length
      )
        fail(file, "navigation 规则必须包含非空 match 和 sourceScopes");
      rule.match.forEach((item) => pattern(item, file, "navigation.documents[].match[]"));
      for (const scope of rule.sourceScopes) {
        only(scope, ["coverageTarget", "source", "include", "exclude"], file, "navigation.sourceScopes[]");
        if (scope.coverageTarget !== undefined) {
          if (
            typeof scope.coverageTarget !== "string" ||
            !scope.coverageTarget ||
            Object.keys(scope).length !== 1
          )
            fail(file, "coverageTarget 不能与来源范围混用");
          continue;
        }
        if (
          typeof scope.source !== "string" ||
          !scope.source ||
          !Array.isArray(scope.include) ||
          !scope.include.length
        )
          fail(file, "sourceScopes 必须引用 source 并声明 include");
        scope.include.forEach((item) => pattern(item, file, "navigation.include[]"));
        for (const excluded of scope.exclude ?? []) {
          only(excluded, ["match", "reason"], file, "navigation.exclude[]");
          if (!Array.isArray(excluded.match) || !excluded.match.length || !excluded.reason?.trim())
            fail(file, "navigation.exclude 必须声明 match 与 reason");
          excluded.match.forEach((item) => pattern(item, file, "navigation.exclude.match[]"));
        }
      }
      return rule;
    }),
  };
}

function collectionHeader(directory) {
  const file = path.resolve(directory, COLLECTION_CONFIG_NAME);
  const raw = fs.existsSync(file) ? readYaml(file) : {};
  const mode = raw.mode ?? (raw.publish === undefined ? "local" : "publish");
  return { file, raw, mode };
}

/** Source discovery precedes preparation of the projects it selects. */
export function loadCollectionModes(directory) {
  const { raw, mode } = collectionHeader(directory);
  return { mode, documentSettings: raw.documents ?? {} };
}

export function loadCollectionConfig(directory, root = projectRootFrom(directory)) {
  directory = path.resolve(directory);
  root = path.resolve(root);
  const { file, raw, mode } = collectionHeader(directory);
  const legacyPublish =
    mode === "publish" || Object.values(raw.documents ?? {}).some((rule) => rule?.mode === "publish");
  const collection = {
    version: 1,
    description: "",
    symbols: "off",
    ...raw,
    mode,
    publish: raw.publish ?? legacyPublish,
  };
  only(
    collection,
    [
      "version",
      "description",
      "mode",
      "publish",
      "symbols",
      "pipeline",
      "search",
      "portal",
      "sources",
      "navigation",
      "pageMoves",
      "checks",
      "minimap",
      "documents",
      "examples",
    ],
    file,
  );
  if (Object.hasOwn(raw, "publish") && typeof raw.publish !== "boolean")
    fail(file, "publish 必须是 true 或 false", "publish");
  if (raw.mode !== undefined && raw.publish !== undefined)
    fail(file, "集合不能同时声明 publish 和旧版 mode", "mode");
  if (!["publish", "local", "off"].includes(mode)) fail(file, "mode 必须是 publish、local 或 off", "mode");
  if (!["off", "optional", "required"].includes(collection.symbols))
    fail(file, "symbols 必须是 off、optional 或 required");
  for (const [name, rule] of Object.entries(collection.documents ?? {})) {
    relative(name, file, "documents key");
    only(
      rule,
      ["mode", "sources", "sourceBase", "sourceAliases", "symbols", "preSourceRevisions"],
      file,
      `documents.${name}`,
    );
    if (rule.mode !== undefined && !["publish", "local", "off"].includes(rule.mode))
      fail(file, `documents.${name}.mode 必须是 publish、local 或 off`);
    if (rule.symbols !== undefined && rule.symbols !== "off")
      fail(file, `documents.${name}.symbols 只能声明 off`);
  }
  if (collection.checks !== undefined) {
    only(collection.checks, ["comments", "sources", "sectionContext"], file, "checks");
    for (const [name, value] of Object.entries(collection.checks))
      if (typeof value !== "boolean") fail(file, `checks.${name} 必须是 boolean`);
    if (collection.checks.sources === false && collection.symbols !== "off")
      fail(file, "关闭来源核验时须同时设置 symbols: off");
  }
  if (collection.minimap !== undefined && typeof collection.minimap !== "boolean")
    fail(file, "minimap 必须是 boolean");
  if (collection.search) only(collection.search, ["includeInSite"], file, "search");
  if (collection.portal)
    only(collection.portal, ["order", "entry", "title", "brand", "repository", "revision"], file, "portal");
  if (collection.portal?.entry) relative(collection.portal.entry, file, "portal.entry");
  const sources = (collection.sources ?? []).map((source) => sourceDeclaration(root, source));
  // 正文 example-asset= 引用的示例目录归集合所有：只能指向本集合声明的本地来源。
  let exampleRoot;
  if (collection.examples !== undefined) {
    const source = sources.find((item) => item.id === collection.examples);
    if (!source || source.kind !== "local")
      fail(file, "examples 必须指向本集合 sources 中声明的本地来源", "examples");
    exampleRoot = source.path;
  }
  for (const [name, rule] of Object.entries(collection.documents ?? {})) {
    if (rule.preSourceRevisions === undefined) continue;
    const overrides = rule.preSourceRevisions;
    if (
      !overrides ||
      typeof overrides !== "object" ||
      Array.isArray(overrides) ||
      !Object.keys(overrides).length
    )
      fail(file, "preSourceRevisions 须按来源名称声明固定 Git 提交", name);
    for (const [id, value] of Object.entries(overrides)) {
      const source = sources.find((item) => item.id === id);
      exactRevision(value, file, `documents.${name}.preSourceRevisions.${id}`);
      if (
        !source ||
        source.kind === "local" ||
        (rule.sources && !rule.sources.includes(id)) ||
        value === (source.revision ?? source.checkout)
      )
        fail(file, "PRE 单篇版本必须指向本文使用的 Git 来源，且区别于集合基线", name);
    }
  }
  const sourceRoot = sources.length
    ? path
        .relative(
          directory,
          sources.length === 1 && sources[0].kind === "local"
            ? path.join(root, sources[0].path)
            : path.join(root, "PROJECTS", sources.length === 1 ? sources[0].path : ""),
        )
        .split(path.sep)
        .join("/")
    : undefined;
  const sourceRootAbsolute = sourceRoot ? path.resolve(directory, sourceRoot) : null;
  const sourceMounts = [];
  // A multi-repository collection uses PROJECTS/ as its logical root. Each registered
  // repository is a managed symlink into the immutable project cache and therefore
  // needs the same explicit, revision-bound admission as an index-resource mount.
  if (sources.length > 1)
    for (const source of sources) {
      const registered = path.join(root, source.kind === "local" ? "" : "PROJECTS", source.path);
      sourceMounts.push({
        mount: registered,
        target: registered,
        ...(source.checkout ? { revision: source.checkout } : { kind: "local" }),
      });
    }
  const collectMounts = (dependencies) => {
    for (const dependency of dependencies ?? []) {
      if (dependency.mount) {
        const declaredSourceRoot = path.join(
          root,
          sources.length === 1 && sources[0].kind === "local" ? "" : "PROJECTS",
          sources.length === 1 ? sources[0].path : "",
        );
        const relativeMount = path.relative(
          declaredSourceRoot,
          path.join(root, "PROJECTS", dependency.mount),
        );
        const resolvedSourceRoot = fs.existsSync(sourceRootAbsolute)
          ? fs.realpathSync(sourceRootAbsolute)
          : sourceRootAbsolute;
        sourceMounts.push({
          mount: path.join(resolvedSourceRoot, relativeMount),
          target: path.join(root, dependency.kind === "local" ? "" : "PROJECTS", dependency.path),
          ...(dependency.revision ? { revision: dependency.revision } : { kind: "local" }),
        });
      }
      collectMounts(dependency.dependencies);
    }
  };
  for (const source of sources) collectMounts(source.dependencies);
  const coverage = loadCoverage(directory);
  return {
    version: collection.version,
    mode,
    documentSettings: collection.documents ?? {},
    ...(collection.pageMoves ? { pageMoves: collection.pageMoves } : {}),
    publish: collection.publish,
    previewPublish: raw.publish !== undefined || legacyPublish,
    symbols: collection.symbols,
    ...(collection.checks ? { checks: collection.checks } : {}),
    ...(collection.minimap === undefined ? {} : { minimap: collection.minimap }),
    ...(collection.pipeline ? { pipeline: collection.pipeline } : {}),
    ...(collection.search ? { search: collection.search } : {}),
    ...(collection.portal ? { portal: collection.portal } : {}),
    description: collection.description,
    ...(sources.length ? { projectSources: sources, sourceRoot } : {}),
    ...(exampleRoot ? { exampleSource: collection.examples, exampleRoot } : {}),
    ...(sourceRootAbsolute && sourceMounts.length ? { _sourceMounts: sourceMounts } : {}),
    ...(collection.navigation ? { navigation: normalizeNavigation(collection.navigation, file) } : {}),
    ...collectionRevisions(directory, collection, sources),
    ...coverage,
  };
}

/** config/resources/sources/ 里所有 pin 住提交的远程仓库，按仓库标识索引。
 *
 * 存在的理由是 portal.repository 反查：集合声明「本文档讲 group/project」，但它的
 * sources 可能是一批外围仓库，钉住的主仓库提交只能从注册表里找。
 * 这里只取反查用的四个字段，不重复 sourceDeclaration 的完整校验 —— 被集合真实引用的
 * 那些 source 另有严格校验，注册表是查询表，不是第二套验证器。 */
export function sourceRegistry(root) {
  const registry = [];
  for (const [id, source] of resourceDeclarations(root, "sources")) {
    if (source.kind === "local" || typeof source.url !== "string") continue;
    const repository = repositoryPath(source.url);
    if (!repository) continue;
    registry.push({
      id,
      repository,
      url: source.url,
      checkout: typeof source.checkout === "string" ? source.checkout : "",
    });
  }
  return registry;
}

export function* resourceDeclarations(root, kind) {
  const seen = new Map();
  for (const directory of resourceDirectories(root, kind)) {
    if (!fs.existsSync(directory)) continue;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".yaml")) continue;
      const id = entry.name.slice(0, -5),
        file = path.join(directory, entry.name);
      if (seen.has(id)) fail(file, `资源 ${id} 已由 ${seen.get(id)} 声明`, "id");
      seen.set(id, file);
      yield [id, readYaml(file)];
    }
  }
}

function declaredMajor(file) {
  const value = readYaml(file);
  if (value && "minor" in value)
    fail(file, "这是旧的版本文件；运行 make version ACTION=major 迁移到由 Git 推导的版本", "minor");
  only(value, ["major"], file);
  if (!Number.isSafeInteger(value?.major) || value.major < 0)
    fail(file, "major 必须是非负整数；只有大版本号由人手工推进", "major");
  return value.major;
}

/* 历史提交里的 major。只取这一个字段：旧格式（A.B.C 加指纹）也带 major，
   迁移后的第一个 new-major 必须看得出它是从哪个号推进来的。 */
function historicalMajor(text) {
  try {
    const value = parseDeclaredYaml(text)?.major;
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

/** The live registration stays outside the frozen input layout. */
export function registeredFramework(root) {
  root = path.resolve(root);
  const marker = path.join(root, ".registered-site.json");
  if (!fs.existsSync(marker)) return null;
  const registration = JSON.parse(fs.readFileSync(marker, "utf8"));
  const { framework, frameworkHead, frameworkDirty, siteHead, siteDirty } = registration;
  if (
    typeof framework !== "string" ||
    path.resolve(framework, ".cache/registered-sites", path.basename(root)) !== root ||
    !fs.existsSync(path.join(framework, ".git")) ||
    (frameworkHead !== undefined &&
      (!/^[a-f0-9]{40,64}$/u.test(frameworkHead) || typeof frameworkDirty !== "boolean")) ||
    (siteHead !== undefined && (!/^[a-f0-9]{40,64}$/u.test(siteHead) || typeof siteDirty !== "boolean"))
  ) {
    throw Error("invalid registered framework origin");
  }
  return registration;
}

/** 本文件声明的大版本号；不推导、不校验历史，供 make version ACTION=major 使用。 */
export function readDeclaredMajor(root = projectRootFrom(process.cwd())) {
  root = registeredFramework(root)?.framework ?? root;
  const file = path.join(root, VERSION_CONFIG_NAME);
  const major = historicalMajor(fs.readFileSync(file, "utf8"));
  if (major === null) fail(file, "major 必须是非负整数", "major");
  return major;
}

/* 根提交给仓库的第一个版本定起点。其后通过只改本文件的专门提交推进大版本。 */
function deriveVersionState(root, file, major, registration) {
  const git = (...args) =>
    execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 2 ** 20,
    }).trim();
  const committedMajor = (revision) => {
    try {
      return historicalMajor(git("show", `${revision}:${VERSION_CONFIG_NAME}`));
    } catch {
      return null; // 该提交里还没有本文件。
    }
  };
  if (git("rev-parse", "--is-shallow-repository") === "true")
    fail(file, "浅克隆无法计算提交序号；请先 git fetch --unshallow", "major");
  const head = registration?.frameworkHead ?? git("rev-parse", "HEAD");
  if (committedMajor(head) !== major)
    fail(file, "major 的改动必须用 make version ACTION=major 单独提交，不能停留在工作区", "major");
  // Comments may change without advancing the major. Find the commit that set it.
  const anchor = git("log", "--first-parent", "--format=%H %P", head, "--", VERSION_CONFIG_NAME)
    .split("\n")
    .map((entry) => entry.split(" "))
    .find(
      ([revision, parent]) =>
        committedMajor(revision) === major && (!parent || committedMajor(parent) !== major),
    )?.[0];
  if (!anchor) fail(file, `找不到大版本 ${major} 的起点提交；请用 make version ACTION=major 推进`, "major");
  const touched = git("diff-tree", "--root", "--no-commit-id", "--name-only", "-r", anchor)
    .split("\n")
    .filter(Boolean);
  const parent = git("rev-list", "--parents", "-n", "1", anchor).split(" ")[1];
  const previous = parent ? committedMajor(parent) : null;
  if (
    parent &&
    (touched.length !== 1 || touched[0] !== VERSION_CONFIG_NAME || (previous !== null && previous >= major))
  )
    fail(
      file,
      `最后一次改动本文件的提交 ${anchor.slice(0, 12)} 不是大版本起点` +
        `（改动 ${touched.length} 个文件，major ${previous ?? "无"} → ${major}）；` +
        "本文件只能由 make version ACTION=major 以单独提交推进",
      "major",
    );
  const time = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString();
  return {
    major,
    minor: Number(git("rev-list", "--count", `${anchor}..${head}`)),
    patch: time.slice(0, 10) + "-" + time.slice(11, 16).replace(":", ""),
    head,
    anchor,
    dirty: registration?.frameworkDirty ?? git("status", "--porcelain", "--untracked-files=normal") !== "",
  };
}

function stampedVersionState(root, file, major) {
  const stamp = path.join(root, VERSION_STAMP_NAME);
  let value;
  try {
    value = JSON.parse(fs.readFileSync(stamp, "utf8"));
  } catch (error) {
    throw new Error(`${stamp}: 没有 Git 仓库时需要构建前写入的版本戳（${error.message}）`, { cause: error });
  }
  if (
    !value ||
    value.major !== major ||
    !Number.isSafeInteger(value.minor) ||
    value.minor < 0 ||
    (value.patch !== undefined &&
      (typeof value.patch !== "string" || !/^\d{4}-\d{2}-\d{2}-\d{4}$/u.test(value.patch))) ||
    typeof value.head !== "string" ||
    !/^[0-9a-f]{40,64}$/u.test(value.head) ||
    typeof value.anchor !== "string" ||
    typeof value.dirty !== "boolean" ||
    (value.siteHead !== undefined &&
      (!/^[a-f0-9]{40,64}$/u.test(value.siteHead) || typeof value.siteDirty !== "boolean"))
  )
    throw new Error(`${stamp}: 版本戳与 ${VERSION_CONFIG_NAME} 不一致或已损坏`);
  return {
    major,
    minor: value.minor,
    patch: value.patch,
    head: value.head,
    anchor: value.anchor,
    dirty: value.dirty,
    ...(value.siteHead ? { siteHead: value.siteHead, siteDirty: value.siteDirty } : {}),
  };
}

/** 产物版本 {major, minor, patch, head, anchor, dirty}。读的入口只有这一个。
 * 有 .git 的工作树从 Git 历史推导；冻结快照没有 .git，读构建前写入的版本戳。
 * 判断 .git 必须看本目录：快照位于仓库的 .cache 之下，向上找会读到活的 HEAD。 */
export function readVersionState(root = projectRootFrom(process.cwd())) {
  const registration = registeredFramework(root);
  if (registration) {
    // The checkout may already have moved on, including its declared major.
    const file = path.join(root, VERSION_CONFIG_NAME);
    const version = registration.frameworkHead
      ? deriveVersionState(registration.framework, file, declaredMajor(file), registration)
      : readVersionState(registration.framework);
    return registration.siteHead
      ? { ...version, siteHead: registration.siteHead, siteDirty: registration.siteDirty }
      : version;
  }
  const file = path.join(root, VERSION_CONFIG_NAME);
  // An isolated preview may have no version state; ordinary builds establish it before rendering.
  if (!fs.existsSync(file)) return { major: 0, minor: 0, head: "", anchor: "", dirty: false };
  if (fs.existsSync(path.join(root, ".git"))) return deriveVersionState(root, file, declaredMajor(file));
  // 旧冻结快照仍带 A.B.C 格式；续跑它们时沿用快照当时记下的号，不再推导。
  const legacy = readYaml(file);
  if (legacy && "minor" in legacy && Number.isSafeInteger(legacy.major) && Number.isSafeInteger(legacy.minor))
    return {
      major: legacy.major,
      minor: legacy.minor,
      head: typeof legacy.projectHead === "string" ? legacy.projectHead : "",
      anchor: "",
      dirty: false,
    };
  return stampedVersionState(root, file, declaredMajor(file));
}

/** 构建前把推导结果写进被忽略的版本戳，随冻结输入进入构建；内容不变时不写。 */
export function writeVersionStamp(root, state) {
  const file = path.join(root, VERSION_STAMP_NAME);
  const text = JSON.stringify(state) + "\n";
  if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === text) return false;
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, text);
  fs.renameSync(temporary, file);
  return true;
}

export const versionText = (state) => `${state.major}.${state.minor}${state.patch ? "." + state.patch : ""}`;

/** 与本文件同步维护的注释头。写回时整份重渲染，注释不会因为自动化而丢失。 */
const VERSION_HEADER = `# 产物版本 A.B.YYYY-MM-DD-HHMM。本文件只写 A。
#
#   A 大版本：唯一手工管理的号，只能用 make version ACTION=major 推进。它生成一个只修改
#     本文件的提交，B 从这个提交起算为 0。
#   B 提交序号：当前 HEAD 在上述提交之后的提交数（git rev-list --count）。
#   日期时间：冻结构建输入前的 UTC+08:00 时间，精确到分钟。
#
# 构建前推导结果写入被 Git 忽略的 config/version.local.json，随冻结输入进入构建。
# 内网正式发版把 major、minor 及其 Git 起点记录到 airi/version.yaml。
# 工作区有未提交改动时 release 带 .dirty 标记。在工作区手改 major，或把 major
# 的改动和其他文件一起提交，构建会直接报错。
`;

export function writeVersionState(root, state) {
  root = registeredFramework(root)?.framework ?? root;
  const file = path.join(root, VERSION_CONFIG_NAME);
  if (!Number.isSafeInteger(state?.major) || state.major < 0) throw Error("major 必须是非负整数");
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, VERSION_HEADER + `major: ${state.major}\n`);
  fs.renameSync(temporary, file);
  return file;
}

/** Read only the cache ownership and retention contract, across checkout versions. */
export function loadCacheSettings(root = projectRootFrom(process.cwd())) {
  const file = path.join(root, PROJECT_CONFIG_NAME);
  const site = mergeCacheDefaults(
    readYaml(file),
    JSON.parse(fs.readFileSync(path.join(root, "config/bootstrap.json"), "utf8")),
  );
  for (const value of [site.buildCacheDir, site.distRoot]) relative(value, file, "cache path");
  byteBudget(site.cacheBudgetBytes, file, "site.cacheBudgetBytes");
  if (!Number.isSafeInteger(site.cacheIdleMaxDays) || site.cacheIdleMaxDays <= 0)
    fail(file, "site.cacheIdleMaxDays 必须是正整数（天）", "cacheIdleMaxDays");
  return site;
}

export function countSettingsDiagnostics(counts) {
  if (!counts || typeof counts !== "object" || Array.isArray(counts)) return ["counts 必须是对象"];
  const errors = [];
  for (const field of Object.keys(counts)) {
    if (!["roots", "excluded"].includes(field)) errors.push(`counts.${field} 是未知字段`);
  }
  for (const field of ["roots", "excluded"]) {
    const paths = counts[field];
    if (
      !Array.isArray(paths) ||
      paths.some(
        (item) =>
          typeof item !== "string" ||
          !item.trim() ||
          item.includes("\\") ||
          item.split("/").some((part) => part === "" || part === "." || part === ".."),
      )
    ) {
      errors.push(`counts.${field} 必须是仓库相对路径数组`);
    } else if (field === "roots" && paths.length === 0) errors.push("counts.roots 不得为空");
  }
  return errors;
}

export function loadCountSettings(root) {
  const file = path.join(root, PROJECT_CONFIG_NAME);
  const bootstrap = JSON.parse(fs.readFileSync(path.join(root, "config/bootstrap.json"), "utf8"));
  const settings = mergeCountDefaults(readYaml(file), bootstrap);
  const errors = countSettingsDiagnostics(settings.counts);
  if (errors.length) fail(file, errors.join("\n"), "counts");
  relative(settings.site.srcRoot, file, "site.srcRoot");
  return settings;
}

/** Validate project settings without discovering documentation consumers. */
export function loadProjectSettings(root = projectRootFrom(process.cwd())) {
  const file = path.join(root, PROJECT_CONFIG_NAME);
  const authored = readYaml(file);
  const bootstrap = JSON.parse(fs.readFileSync(path.join(root, "config/bootstrap.json"), "utf8"));
  const config = mergeProjectDefaults(authored, bootstrap);
  only(config, ["audits", "build", "collections", "counts", "formats", "s3", "site"], file);
  only(
    config.site,
    [
      "assets",
      "astroAssetsDir",
      "base",
      "buildCacheDir",
      "cacheBudgetBytes",
      "cacheIdleMaxDays",
      "disk",
      "cacheDir",
      "clientArtifacts",
      "defaultTheme",
      "distRoot",
      "externalHeaderPrefixes",
      "indexFile",
      "mapDelivery",
      "portal",
      "publish",
      "releaseFile",
      "showCredit",
      "sourceDigestMeta",
      "sourceManifestFile",
      "srcRoot",
      "targetNode",
      "themeStorageKey",
    ],
    file,
    "site",
  );
  if (
    !Array.isArray(config.site.externalHeaderPrefixes) ||
    config.site.externalHeaderPrefixes.some((prefix) => typeof prefix !== "string" || !prefix.trim())
  )
    fail(file, "site.externalHeaderPrefixes 必须是非空字符串数组", "site.externalHeaderPrefixes");
  if (typeof config.site.showCredit !== "boolean")
    fail(file, "site.showCredit 必须是布尔值", "site.showCredit");
  if (!["live", "prebuilt"].includes(config.site.mapDelivery))
    fail(file, "site.mapDelivery 必须是 live 或 prebuilt", "site.mapDelivery");
  /* 版本号以前写在 site.portal.version，现在由 config/version.yaml 推进、这里只读；
     单独拦一次是为了让老配置拿到「该删掉它」而不是一句「未知字段」。 */
  if (config.site?.portal?.version !== undefined)
    fail(
      file,
      `site.portal.version 已由 ${VERSION_CONFIG_NAME} 推进（只保留大版本号手动管理），不再由 project.yaml 声明`,
      "version",
    );
  only(config.site?.portal, ["brand", "intro", "output", "repository"], file, "site.portal");
  only(config.site?.portal?.intro, ["source", "output", "title"], file, "site.portal.intro");
  only(config.audits, ["coverage", "excludeDefault", "themes", "viewports"], file, "audits");
  only(
    config.audits?.coverage,
    [
      "comparison",
      "externalSourcePrefixes",
      "ignoreDirectories",
      "maxGlobExpansions",
      "nonSourceLanguages",
      "omissionTokens",
      "report",
    ],
    file,
    "audits.coverage",
  );
  only(
    config.audits?.coverage?.comparison,
    [
      "allowAppendedComments",
      "allowExtraCommentLines",
      "ignoreIndentation",
      "ignoreTrailingWhitespace",
      "preserveSourceComments",
    ],
    file,
    "audits.coverage.comparison",
  );
  only(
    config.audits?.coverage?.report,
    ["bridgeBlankLines", "contextsPerRow", "rangesPerRow", "summaryIssueLimit"],
    file,
    "audits.coverage.report",
  );
  only(config.build, ["env", "nodeVersion", "performance", "resources"], file, "build");
  only(
    config.build?.env,
    [
      "cacheScope",
      "canonicalSourceRoot",
      "clientArtifactDir",
      "dslValidationCache",
      "pipelineFingerprint",
      "renderHermetic",
      "renderProbeLog",
      "renderTelemetryDisabled",
      "searchIndexCache",
      "searchIndexFingerprint",
      "sourceManifest",
      "sourceRoot",
    ],
    file,
    "build.env",
  );
  only(config.build?.performance, ["searchPackMaxBytes", "searchPackTargetBytes"], file, "build.performance");
  only(
    config.build?.resources,
    ["defaultProfile", "detected", "policy", "profiles", "version"],
    file,
    "build.resources",
  );
  only(
    config.build?.resources?.detected,
    ["cpu", "memoryBytes", "physical"],
    file,
    "build.resources.detected",
  );
  for (const [name, profile] of Object.entries(config.build?.resources?.profiles ?? {})) {
    if (!["balanced", "memory", "speed"].includes(name))
      fail(file, `build.resources.profiles 未知配置: ${name}`);
    only(profile, ["cpuShare", "memoryGiB", "memoryShare"], file, `build.resources.profiles.${name}`);
  }
  only(config.collections, ["commitAbbrevLen", "defaultBranch", "excludeDefault"], file, "collections");
  try {
    validateCollectionExclusions(config.collections?.excludeDefault);
  } catch (error) {
    fail(file, error.message, "excludeDefault");
  }
  only(config.counts, ["excluded", "roots"], file, "counts");
  only(config.formats, ["cppComments"], file, "formats");
  only(
    config.formats?.cppComments,
    ["gap", "maxColumn", "verboseCommentWidth", "verboseGap"],
    file,
    "formats.cppComments",
  );
  only(
    config.s3,
    ["bucket", "cacheControl", "credentials", "endpoint", "region", "signatureVersion"],
    file,
    "s3",
  );
  only(config.s3?.credentials, ["accessKeyEnvVars", "file", "secretKeyEnvVars"], file, "s3.credentials");
  only(config.site?.assets, ["dir", "logo", "mascot"], file, "site.assets");
  only(config.site?.cacheDir, ["check", "dev", "prod"], file, "site.cacheDir");
  only(config.site?.clientArtifacts, ["app", "diagram", "dir", "portal"], file, "site.clientArtifacts");
  only(config.site?.publish, ["portal", "preservePrefixes"], file, "site.publish");
  for (const value of [config.site?.srcRoot, config.site?.distRoot, config.site?.buildCacheDir])
    if (value !== undefined) relative(value, file, "site path");
  byteBudget(config.site?.cacheBudgetBytes, file, "site.cacheBudgetBytes");
  // 闲置天数同理：0 等于「每次都删光」，小数会让截止时间悄悄偏移。
  const idleDays = config.site?.cacheIdleMaxDays;
  if (idleDays !== undefined && (!Number.isSafeInteger(idleDays) || idleDays <= 0))
    fail(file, "site.cacheIdleMaxDays 必须是正整数（天）", "cacheIdleMaxDays");
  only(config.site?.disk, ["minimumFreeBytes", "pressureFreeBytes", "estimatedBytes"], file, "site.disk");
  for (const key of ["minimumFreeBytes", "pressureFreeBytes", "estimatedBytes"])
    byteBudget(config.site?.disk?.[key], file, "site.disk." + key);
  if (
    (config.site?.disk?.pressureFreeBytes ?? 32 * 2 ** 30) <
    (config.site?.disk?.minimumFreeBytes ?? 20 * 2 ** 30)
  )
    throw Error("site.disk.pressureFreeBytes must be >= minimumFreeBytes");
  return config;
}

/** Full site configuration additionally validates and derives every portal entry. */
export function loadProjectConfig(root = projectRootFrom(process.cwd())) {
  const config = loadProjectSettings(root);
  const file = path.join(root, PROJECT_CONFIG_NAME);
  const version = readVersionState(root);
  const registry = sourceRegistry(root);
  const identities = {};
  const systems = [];
  const portalOrders = new Map();
  for (const directory of collectionDirectories(path.join(root, config.site?.srcRoot ?? "docs"), root)) {
    const collectionFile = path.join(directory, COLLECTION_CONFIG_NAME);
    const collectionId = path
      .relative(path.join(root, config.site?.srcRoot ?? "docs"), directory)
      .split(path.sep)
      .join("/");
    if (!selectCollections([collectionId], { excluded: config.collections?.excludeDefault }).length) continue;
    const collection = loadCollectionConfig(directory, root);
    const names = collectionNames(directory).filter((name) => documentMode(collection, name) !== "off");
    if (!names.length || collection.pipeline === "review" || collection.search?.includeInSite === false)
      continue;
    const label = path.basename(directory);
    const remote = (collection.projectSources ?? []).filter((source) => source.kind !== "local");
    const portal = {
      order: Number.MAX_SAFE_INTEGER,
      entry: names[0],
      title: label,
      brand: collection.portal?.title ?? label,
      repository: remote.length === 1 ? remote[0].url : config.site?.portal?.repository,
      ...collection.portal,
    };
    collection.portal = portal;
    if (!names.includes(portal.entry)) portal.entry = names[0];
    /* 顶栏身份：品牌、仓库、提交三者必须都能追到一个明确来源，缺一个就报错，
       不回退到默认值 —— 顶栏是读者判断「这份文档在讲哪个仓库的哪一版」的地方，
       猜错会被当成事实。这里读声明的 sources 而不是整个集合配置：只需要 kind/url。 */
    const resolved = resolvePortalIdentity({
      brand: collection.portal.brand,
      repository: collection.portal.repository,
      revision: collection.portal.revision,
      sources: collection.projectSources ?? [],
      registry,
      projectRepository: config.site?.portal?.repository,
      projectHead: version.head,
    });
    for (const message of resolved.errors) fail(collectionFile, message);
    identities[collectionId] = resolved.identity;
    portalOrders.set(collection.portal.order, collectionId);
    systems.push({
      order: collection.portal.order,
      collection: collectionId,
      entry: collection.portal.entry,
      title: collection.portal.title,
    });
  }
  systems.sort((a, b) => a.order - b.order || a.collection.localeCompare(b.collection));
  if (config.site?.portal) {
    config.site.portal.systems = systems.map(({ order: _order, ...system }) => system);
    const text = versionText(version);
    config.site.portal.version = text;
    /* release 是本产物唯一的身份串：版本之外还带上本仓库 HEAD 与未提交标记。B 已随
       提交前进，HEAD 让同号的不同检出（例如两条分支的第 N 个提交）仍可区分。 */
    const head = abbreviateRevision(version.head, config.collections?.commitAbbrevLen);
    const site = abbreviateRevision(version.siteHead, config.collections?.commitAbbrevLen);
    const build = [head, site].filter(Boolean).join(".");
    config.site.portal.release = build
      ? `${text}+${build}${version.dirty || version.siteDirty ? ".dirty" : ""}`
      : text;
    const abbrevLen = config.collections?.commitAbbrevLen;
    if (systems.length === 0 && config.site.portal.intro && !config.site.portal.repository) {
      config.site.portal.identity = identityLabels({ brand: config.site.portal.brand, repositoryUrl: "./" });
    } else {
      const site = resolvePortalIdentity({
        brand: config.site.portal.brand,
        repository: config.site.portal.repository,
        registry,
        projectRepository: config.site.portal.repository,
        projectHead: version.head,
      });
      for (const message of site.errors) fail(file, `site.portal: ${message}`);
      config.site.portal.identity = identityLabels(site.identity, abbrevLen);
    }
    config.site.portal.identities = Object.fromEntries(
      Object.entries(identities).map(([id, identity]) => [id, identityLabels(identity, abbrevLen)]),
    );
  }
  return config;
}

export function loadPublicDefaults(root = projectRootFrom(process.cwd())) {
  return readPublicDefaults(root);
}

export function discoverCollectionFiles(root = projectRootFrom(process.cwd())) {
  return collectionDirectories(path.join(root, loadProjectConfig(root).site.srcRoot), root);
}

/** Source provisioning consumes declarations, without a Markdown/portal dependency. */
export function discoverCollectionMetadata(root = projectRootFrom(process.cwd())) {
  return collectionMetadataDirectories(path.join(root, loadProjectSettings(root).site.srcRoot), root);
}

export function collectionMetadataDirectories(source, root) {
  const result = [];
  const visit = (directory) => {
    if (!fs.existsSync(directory)) return;
    const entries = fs.readdirSync(directory, { withFileTypes: true });
    if (entries.some((entry) => entry.isFile() && entry.name === COLLECTION_CONFIG_NAME))
      result.push(directory);
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const child = path.join(directory, entry.name);
      if (entry.isDirectory() || (entry.isSymbolicLink() && frozenDirectoryAtRoot(child, root))) visit(child);
    }
  };
  visit(source);
  return result.sort((a, b) => a.localeCompare(b));
}
