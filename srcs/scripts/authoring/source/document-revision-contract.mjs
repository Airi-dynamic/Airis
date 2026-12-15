/** Pure revision validation and projection; configuration discovery belongs to the host. */
import path from "node:path";
const COMMIT_RE = /^[0-9a-f]{40}$/u;
const REPOSITORY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

function validBranch(branch) {
  return (
    typeof branch === "string" &&
    branch.length > 0 &&
    branch !== "HEAD" &&
    !branch.startsWith("-") &&
    !branch.endsWith(".") &&
    !/[\u0000-\u0020\u007f~^:?*[\\]/u.test(branch) &&
    !branch.includes("..") &&
    !branch.includes("@{") &&
    branch.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock"))
  );
}

function validEntry(entry) {
  return (
    typeof entry === "string" &&
    entry.endsWith(".md") &&
    !/[\\:*?[\]{}#\u0000-\u001f]/u.test(entry) &&
    !entry.split("/").some((part) => !part || part === "." || part === "..")
  );
}

/** Validate the flattened records consumed by the renderer. A repository-qualified
 * entry may occur more than once so one H1 can carry several source baselines. */
export function validateDocumentRevisions(revisions, defaultBranch = "master") {
  if (revisions === undefined) return [];
  if (!Array.isArray(revisions)) return ["collection.yaml 的 revisions 必须是数组"];
  const errors = [],
    keys = new Set(),
    entryRepositories = new Map();
  for (const [index, revision] of revisions.entries()) {
    const key = `revisions[${index}]`;
    if (!revision || typeof revision !== "object" || Array.isArray(revision)) {
      errors.push(`${key} 必须是对象`);
      continue;
    }
    for (const field of Object.keys(revision)) {
      if (!["entry", "repository", "branch", "commit"].includes(field))
        errors.push(`${key}.${field} 是未知字段`);
    }
    const { entry, repository, branch = defaultBranch, commit } = revision;
    if (!validEntry(entry)) {
      errors.push(`${key}.entry 必须是相对于集合目录的 Markdown 文件路径`);
    }
    if (repository !== undefined && (typeof repository !== "string" || !REPOSITORY_ID_RE.test(repository)))
      errors.push(`${key}.repository 必须是合法的仓库 id`);
    if (!validBranch(branch)) errors.push(`${key}.branch 必须是合法的 Git 分支名`);
    if (typeof commit !== "string" || !COMMIT_RE.test(commit))
      errors.push(`${key}.commit 必须是完整的40位小写提交号`);
    if (validEntry(entry)) {
      const identity = `${entry}\u0000${repository ?? ""}`;
      if (keys.has(identity)) errors.push(`${key} 重复: ${entry}${repository ? ` / ${repository}` : ""}`);
      else keys.add(identity);
      const repositories = entryRepositories.get(entry) ?? [];
      repositories.push(repository);
      entryRepositories.set(entry, repositories);
    }
  }
  for (const [entry, repositories] of entryRepositories) {
    if (repositories.length > 1 && repositories.some((repository) => repository === undefined))
      errors.push(`${entry} 绑定多个源码版本时，每条记录都必须提供 repository`);
  }
  return errors;
}

function validRepositoryPath(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !path.isAbsolute(value) &&
    !value.includes("\\") &&
    !/[?*{}[\]\u0000-\u001f]/u.test(value) &&
    (value === "." || !value.split("/").some((part) => !part || part === "." || part === ".."))
  );
}

function validateRepositories(repositories, defaultBranch) {
  if (!Array.isArray(repositories) || !repositories.length)
    return ["多仓库集合的 repositories 必须是非空数组"];
  const errors = [],
    ids = new Set(),
    paths = new Set();
  for (const [index, repository] of repositories.entries()) {
    const key = `repositories[${index}]`;
    if (!repository || typeof repository !== "object" || Array.isArray(repository)) {
      errors.push(`${key} 必须是对象`);
      continue;
    }
    for (const field of Object.keys(repository)) {
      if (!["id", "path", "branch", "commit"].includes(field)) errors.push(`${key}.${field} 是未知字段`);
    }
    const { id, path: repositoryPath, branch = defaultBranch, commit } = repository;
    if (typeof id !== "string" || !REPOSITORY_ID_RE.test(id)) errors.push(`${key}.id 必须是合法的仓库 id`);
    else if (ids.has(id)) errors.push(`${key}.id 重复: ${id}`);
    else ids.add(id);
    if (!validRepositoryPath(repositoryPath)) errors.push(`${key}.path 必须是 sourceRoot 内的相对目录`);
    else if (paths.has(repositoryPath)) errors.push(`${key}.path 重复: ${repositoryPath}`);
    else paths.add(repositoryPath);
    if (!validBranch(branch)) errors.push(`${key}.branch 必须是合法的 Git 分支名`);
    if (typeof commit !== "string" || !COMMIT_RE.test(commit))
      errors.push(`${key}.commit 必须是完整的40位小写提交号`);
  }
  return errors;
}

function validateRepositoryCoverage(config, repositories) {
  const errors = [];
  const paths = repositories
    .filter((repository) => validRepositoryPath(repository?.path))
    .map((repository) => ({ id: repository.id, path: repository.path }));
  const check = (value, owner) => {
    if (typeof value !== "string" || !value) return;
    const matches = paths.filter(
      (repository) =>
        repository.path === "." || value === repository.path || value.startsWith(`${repository.path}/`),
    );
    if (!matches.length) errors.push(`${owner} 未落入任何 repositories[].path: ${value}`);
    else if (matches.length > 1)
      errors.push(`${owner} 同时落入多个仓库: ${matches.map((repository) => repository.id).join(", ")}`);
  };
  for (const [index, target] of (Array.isArray(config.targets) ? config.targets : []).entries()) {
    for (const [includeIndex, include] of (Array.isArray(target?.include) ? target.include : []).entries())
      check(include, `targets[${index}].include[${includeIndex}]`);
  }
  for (const [index, document] of (Array.isArray(config.documents) ? config.documents : []).entries()) {
    if (document?.sourceBase !== undefined) check(document.sourceBase, `documents[${index}].sourceBase`);
    for (const [alias, target] of Object.entries(document?.sourceAliases ?? {}))
      check(target, `documents[${index}].sourceAliases[${JSON.stringify(alias)}]`);
  }
  return errors;
}

/** Validate the revision portion of one collection.yaml.
 *
 * Single-repository collections keep the original revisions[{entry,commit}]
 * form. Multi-repository collections declare immutable repository identities once,
 * then bind each version-bearing page with revisions[{entry,repositories:[id]}]. */
export function validateCollectionRevisions(
  config,
  defaultBranch = "master",
  { requireSourceBaseline = false } = {},
) {
  const errors = [];
  const hasRepositories = config?.repositories !== undefined;
  const sourceBacked = typeof config?.sourceRoot === "string" && Boolean(config.sourceRoot.trim());
  // Local resources are frozen by treeDigest in symbols.lock and source
  // evidence, not by a fabricated Git revision. Mixed/Git collections retain
  // the mandatory historical baseline checks below.
  const localOnly =
    Array.isArray(config?.projectSources) &&
    config.projectSources.length > 0 &&
    config.projectSources.every((source) => source.kind === "local");
  if (
    !hasRepositories &&
    new Set(
      (config?.revisions ?? [])
        .filter(
          (item) =>
            config.documentSettings?.[item?.entry]?.preSourceRevisions?.[config.projectSources?.[0]?.id] !==
            item?.commit,
        )
        .map((item) => item?.commit)
        .filter(Boolean),
    ).size > 1
  )
    errors.push("同一集合的同一源码仓库只能绑定一个提交；请修复摘抄和行号，不得按文档选择不同基线");
  if (Array.isArray(config?.contextRevisions) && config.contextRevisions.length)
    errors.push("禁止 contextRevisions 混合配置；源码区间必须使用集合的唯一基线");
  if (config?.contextRevisions !== undefined) {
    if (!Array.isArray(config.contextRevisions)) {
      errors.push("contextRevisions 必须是数组");
    } else {
      if (hasRepositories) errors.push("多仓库集合暂不支持 contextRevisions");
      if (!sourceBacked) errors.push("contextRevisions 必须绑定 sourceRoot");
      const entries = new Set(
        (Array.isArray(config.revisions) ? config.revisions : []).map((item) => item?.entry),
      );
      const commits = new Set(
        (Array.isArray(config.projectSources) ? config.projectSources : []).flatMap(
          (item) => item?.commits ?? [item?.checkout],
        ),
      );
      const seen = new Set();
      for (const [index, item] of config.contextRevisions.entries()) {
        const key = `contextRevisions[${index}]`;
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          errors.push(`${key} 必须是对象`);
          continue;
        }
        for (const field of Object.keys(item))
          if (!["entry", "source", "range", "commit"].includes(field))
            errors.push(`${key}.${field} 是未知字段`);
        if (!validEntry(item.entry) || !entries.has(item.entry)) errors.push(`${key}.entry 未绑定正文版本`);
        if (!validRepositoryPath(item.source) || item.source === ".") errors.push(`${key}.source 非法`);
        if (typeof item.range !== "string" || !/^L\d+(?:-L?\d+)?(?:,L?\d+(?:-L?\d+)?)*$/u.test(item.range))
          errors.push(`${key}.range 必须是精确源码行范围`);
        if (typeof item.commit !== "string" || !COMMIT_RE.test(item.commit) || !commits.has(item.commit))
          errors.push(`${key}.commit 必须是 projectSources 中声明的完整提交`);
        const identity = `${item.entry}\u0000${item.source}\u0000${item.range}`;
        if (seen.has(identity)) errors.push(`${key} 重复`);
        seen.add(identity);
      }
    }
  }
  if (hasRepositories) {
    errors.push(...validateRepositories(config.repositories, defaultBranch));
    if (Array.isArray(config.repositories))
      errors.push(...validateRepositoryCoverage(config, config.repositories));
    if (!sourceBacked) errors.push("声明 repositories 的集合必须提供 sourceRoot");
    if (!Array.isArray(config.revisions) || !config.revisions.length) {
      errors.push("多仓库集合必须用 revisions 把入口文档绑定到 repositories");
      return errors;
    }
    const known = new Set(
      (Array.isArray(config.repositories) ? config.repositories : []).map((item) => item?.id),
    );
    const referenced = new Set();
    const entries = new Set();
    for (const [index, revision] of config.revisions.entries()) {
      const key = `revisions[${index}]`;
      if (!revision || typeof revision !== "object" || Array.isArray(revision)) {
        errors.push(`${key} 必须是对象`);
        continue;
      }
      for (const field of Object.keys(revision)) {
        if (!["entry", "repositories"].includes(field)) errors.push(`${key}.${field} 是未知字段`);
      }
      if (!validEntry(revision.entry)) errors.push(`${key}.entry 必须是相对于集合目录的 Markdown 文件路径`);
      else if (entries.has(revision.entry)) errors.push(`${key}.entry 重复: ${revision.entry}`);
      else entries.add(revision.entry);
      if (!Array.isArray(revision.repositories) || !revision.repositories.length) {
        errors.push(`${key}.repositories 必须是非空仓库 id 数组`);
        continue;
      }
      const local = new Set();
      for (const repository of revision.repositories) {
        if (typeof repository !== "string" || !REPOSITORY_ID_RE.test(repository)) {
          errors.push(`${key}.repositories 含非法仓库 id`);
        } else if (local.has(repository)) {
          errors.push(`${key}.repositories 重复: ${repository}`);
        } else if (!known.has(repository)) {
          errors.push(`${key}.repositories 引用了未声明仓库: ${repository}`);
        } else {
          local.add(repository);
          referenced.add(repository);
        }
      }
    }
    for (const repository of known) {
      if (repository && !referenced.has(repository))
        errors.push(`仓库 ${repository} 未绑定到任何 revisions 入口`);
    }
  } else {
    errors.push(...validateDocumentRevisions(config?.revisions, defaultBranch));
    if (
      requireSourceBaseline &&
      sourceBacked &&
      !localOnly &&
      (!Array.isArray(config.revisions) || !config.revisions.length)
    )
      errors.push(
        "声明 sourceRoot 的集合必须提供源码版本：单仓库使用 revisions，多仓库使用 repositories + revisions",
      );
  }
  return errors;
}

/** Resolve either config form into the renderer's flat revision records. */
export function resolveDocumentRevisions(
  config,
  defaultBranch = "master",
  { requireSourceBaseline = false } = {},
) {
  const errors = validateCollectionRevisions(config, defaultBranch, { requireSourceBaseline });
  if (errors.length) throw new Error(errors.join("; "));
  if (config?.repositories === undefined)
    return (config?.revisions ?? []).map((revision) => ({ branch: defaultBranch, ...revision }));
  const repositories = new Map(config.repositories.map((repository) => [repository.id, repository]));
  return config.revisions.flatMap((revision) =>
    revision.repositories.map((id) => {
      const repository = repositories.get(id);
      return {
        entry: revision.entry,
        repository: id,
        branch: repository.branch ?? defaultBranch,
        commit: config.documentSettings?.[revision.entry]?.preSourceRevisions?.[id] ?? repository.commit,
      };
    }),
  );
}
