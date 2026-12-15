/** Static semantic navigation protocol. No filesystem, compiler or UI policy here. */
import { keyOf } from "../storage/content-identity.mjs";

export const SYMBOL_ABI = "airi-symbols/2";
export const SYMBOL_ACTIONS = [
  "definition",
  "declaration",
  "references",
  "typeDefinition",
  "implementation",
  "incoming",
  "outgoing",
  "explain",
  "hover",
  "outline",
  "symbolSearch",
  "typeHierarchy",
  "documentHighlight",
  "inlayHints",
  "diagnostics",
];
const HASH = /^[a-f0-9]{64}$/;
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function fail(message) {
  throw Error(`[symbols] ${message}`);
}
export function record(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${label} must be an object`);
  return value;
}
function fields(value, allowed, label) {
  record(value, label);
  for (const name of Object.keys(value)) if (!allowed.includes(name)) fail(`unknown ${label}.${name}`);
}
export function relativePath(value, label = "path") {
  if (
    typeof value !== "string" ||
    !value ||
    /[\\\x00-\x1f:]/u.test(value) ||
    value.startsWith("/") ||
    value.split("/").some((p) => !p || p === "." || p === "..")
  )
    fail(`unsafe ${label}: ${JSON.stringify(value)}`);
  return value;
}
export function hash(value, label = "digest") {
  if (typeof value !== "string" || !HASH.test(value)) fail(`invalid ${label}`);
  return value;
}
export function revision(value) {
  if (typeof value !== "string" || !COMMIT.test(value))
    fail("revision must be a full immutable Git commit, not HEAD/branch/WORKTREE");
  return value;
}
export function symbolMode(config, override) {
  const policy = config?.symbols ?? "off";
  if (!["off", "optional", "required"].includes(policy))
    fail("collection symbols policy must be off, optional or required");
  if (override !== undefined && !["off", "required"].includes(override))
    fail("symbols build option must be off or required");
  if (policy === "required" && override === "off") fail("required collection symbols cannot be disabled");
  if (policy === "off" && override === "required") fail("symbols are disabled for this collection");
  return override ?? (policy === "required" ? "required" : "off");
}

export const documentUsesSymbols = (config, name) => config.documentSettings?.[name]?.symbols !== "off";
export const projectUsesIndex = (project) => project.indexing !== "off";

export function collectionIndexesProject(config, project) {
  return (
    projectUsesIndex(project) &&
    !(config.projectSources ?? []).some(
      (source) =>
        source.indexing === "off" &&
        (source.kind === "local"
          ? project.kind === "local" && source.path === project.root
          : project.root === "PROJECTS/" + source.path),
    )
  );
}

/** Exact project snapshots and explicit document bindings; never infer a revision from a badge. */
export function validateSymbolLock(lock) {
  fields(
    lock,
    lock.version === 3
      ? ["version", "projects", "collections", "acceptances"]
      : ["version", "projects", "collections"],
    "lock",
  );
  if (![1, 2, 3].includes(lock.version)) fail("unsupported symbols.lock.json version");
  record(lock.projects, "projects");
  record(lock.collections, "collections");
  for (const [id, project] of Object.entries(lock.projects)) {
    relativePath(id, "project id");
    fields(
      project,
      lock.version >= 2
        ? [
            "kind",
            "root",
            "revision",
            "treeDigest",
            "include",
            "exclude",
            "configuration",
            "index",
            "indexing",
          ]
        : ["root", "revision", "configuration", "index", "indexing"],
      `project ${id}`,
    );
    relativePath(project.root, "project root");
    const kind = project.kind ?? "git";
    if (kind === "git") {
      if (!project.root.startsWith("PROJECTS/") || project.root.startsWith("PROJECTS/bundles/"))
        fail(`${id}: Git project root must be a repository under PROJECTS/`);
      revision(project.revision);
      if (project.treeDigest !== undefined || project.include !== undefined || project.exclude !== undefined)
        fail(`${id}: Git project cannot declare local tree fields`);
    } else if (kind === "local" && lock.version >= 2) {
      if (project.root.startsWith("PROJECTS/") || project.root.startsWith(".cache/"))
        fail(`${id}: local project must be a versioned docs resource`);
      hash(project.treeDigest, `${id}.treeDigest`);
      if (project.revision !== undefined) fail(`${id}: local project cannot declare a Git revision`);
      for (const [label, patterns] of [
        ["include", project.include ?? ["**/*"]],
        ["exclude", project.exclude ?? []],
      ])
        if (!Array.isArray(patterns) || patterns.some((item) => typeof item !== "string" || !item))
          fail(`${id}: ${label} must be an array of nonempty patterns`);
    } else fail(`${id}: unsupported project kind`);
    record(project.configuration, `${id}.configuration`);
    if (project.indexing !== undefined && project.indexing !== "off")
      fail(`${id}: indexing must be off when declared`);
    if (project.index !== undefined) hash(project.index, `${id}.index`);
  }
  validateRootAcceptances(lock);
  for (const [id, collection] of Object.entries(lock.collections)) {
    relativePath(id, "collection id");
    fields(collection, ["documents"], `collection ${id}`);
    record(collection.documents, `${id}.documents`);
    const revisionsByRoot = new Map();
    for (const [name, binding] of Object.entries(collection.documents)) {
      const revisions = binding.preOnly === true ? new Map() : revisionsByRoot;
      for (const item of [
        ...(binding.sources ?? (binding.project ? [binding] : [])),
        ...(binding.contextProjects ?? []),
      ]) {
        const project = lock.projects[item.project];
        if (!project || (project.kind ?? "git") !== "git") continue;
        const prior = revisions.get(project.root);
        if (prior && prior.revision !== project.revision)
          fail(
            `${id}/${name}: mixed source revisions for ${project.root}: ${prior.revision} (${prior.document}) and ${project.revision}; repair excerpts against one collection baseline`,
          );
        revisions.set(project.root, { revision: project.revision, document: name });
      }
    }
    for (const [name, binding] of Object.entries(collection.documents)) {
      relativePath(name, "document");
      if (!name.endsWith(".md") || name.includes("/") || [..."*?[]{}"].some((char) => name.includes(char)))
        fail(`${id}: document bindings require exact Markdown filenames, not globs`);
      fields(
        binding,
        ["project", "sourceBase", "aliases", "kind", "sources", "contextProjects", "preOnly"],
        `${id}/${name}`,
      );
      if (
        binding.preOnly !== undefined &&
        (binding.preOnly !== true || binding.kind === "example" || binding.contextProjects?.length)
      )
        fail(`${id}/${name}: PRE version override requires an exact document source binding`);
      if (binding.kind === "example") {
        if (!binding.project) {
          if (Object.keys(binding).length !== 1)
            fail(`${id}/${name}: unbound example cannot declare source fields`);
          continue;
        }
        if (binding.sources || binding.contextProjects)
          fail(`${id}/${name}: example may bind one docs-managed project only`);
      }
      if (binding.kind !== undefined && !["source", "example"].includes(binding.kind))
        fail(`${id}/${name}: invalid binding kind`);
      if (binding.sources && (binding.project || binding.sourceBase || binding.aliases))
        fail(`${id}/${name}: sources cannot be mixed with a default project`);
      if (binding.sources && (!Array.isArray(binding.sources) || !binding.sources.length))
        fail("sources must be a nonempty array");
      if (binding.contextProjects !== undefined) {
        if (binding.sources || !binding.project || !Array.isArray(binding.contextProjects))
          fail(`${id}/${name}: contextProjects requires one default project`);
        const seenContexts = new Set();
        for (const item of binding.contextProjects) {
          fields(item, ["source", "range", "project"], "context project");
          relativePath(item.source, "context source");
          if (typeof item.range !== "string" || !/^L\d+(?:-L?\d+)?(?:,L?\d+(?:-L?\d+)?)*$/u.test(item.range))
            fail(`${id}/${name}: context project requires an exact line range`);
          if (!Object.hasOwn(lock.projects, item.project)) fail(`${id}/${name}: unknown context project`);
          const identity = `${item.source}\u0000${item.range}`;
          if (seenContexts.has(identity)) fail(`${id}/${name}: duplicate context project`);
          seenContexts.add(identity);
        }
      }
      const prefixes = new Set();
      let defaults = 0;
      for (const item of binding.sources ?? [binding]) {
        if (binding.sources)
          fields(item, ["project", "prefix", "default", "sourceBase", "aliases"], "source binding");
        if (typeof item.project !== "string" || !Object.hasOwn(lock.projects, item.project))
          fail(`${id}/${name}: unknown project ${item.project}`);
        if (item.sourceBase !== undefined && item.sourceBase !== ".")
          relativePath(item.sourceBase, "sourceBase");
        if (binding.sources) {
          if (item.default === true) {
            if (item.prefix !== undefined || ++defaults > 1)
              fail("source binding may have only one unprefixed default project");
          } else {
            if (item.default !== undefined) fail("source binding default must be true when present");
            relativePath(item.prefix, "source prefix");
            if (
              [...prefixes].some(
                (prefix) =>
                  prefix === item.prefix ||
                  prefix.startsWith(item.prefix + "/") ||
                  item.prefix.startsWith(prefix + "/"),
              )
            )
              fail("ambiguous project source prefixes");
            prefixes.add(item.prefix);
          }
        }
        if (item.aliases !== undefined) {
          record(item.aliases, "aliases");
          for (const [from, to] of Object.entries(item.aliases)) {
            relativePath(from);
            relativePath(to);
          }
        }
      }
    }
  }
  return lock;
}

export const bindingProjects = (binding) =>
  binding.kind === "example" && !binding.project
    ? []
    : [
        ...new Set(
          [...(binding.sources ?? [binding]), ...(binding.contextProjects ?? [])].map((item) => item.project),
        ),
      ];

/** Scheduling, collection names and absolute workspace paths deliberately do not enter this key. */
/** Admission is a property of an accepted root, not an input to semantic
 * collection. A single atomic lock write publishes root + policy together. */
export function validateRootAcceptances(lock) {
  if (lock.acceptances === undefined) return {};
  if (lock.version !== 3) fail("root acceptance bindings require lock v3");
  record(lock.acceptances, "acceptances");
  for (const [id, binding] of Object.entries(lock.acceptances)) {
    relativePath(id, "acceptance project");
    fields(binding, ["index", "request", "policy"], `acceptance ${id}`);
    hash(binding.index);
    hash(binding.request);
    const project = lock.projects[id];
    if (!project || project.index !== binding.index || projectRequestKey(id, project) !== binding.request)
      fail(`${id}: acceptance binding differs from accepted root or compilation request`);
    fields(binding.policy, ["path", "sha256"], `acceptance ${id}.policy`);
    relativePath(binding.policy.path, "acceptance policy");
    hash(binding.policy.sha256);
    if (!binding.policy.path.startsWith("reports/") || !binding.policy.path.endsWith(".json"))
      fail("root acceptance policy must be a versioned JSON report");
  }
  return lock.acceptances;
}

/** Candidate preparation is not acceptance. Detach only the edited project's
 * old admission pointer in the private counterfactual lock, never on disk. */
export function candidateProjectLock(lock, id, project) {
  validateSymbolLock(lock);
  if (!lock.projects[id]) fail("cannot prepare an unknown project");
  const next = { ...lock, projects: { ...lock.projects, [id]: project } };
  if (lock.acceptances !== undefined) {
    next.acceptances = { ...lock.acceptances };
    delete next.acceptances[id];
  }
  validateSymbolLock(next);
  return next;
}

export function projectRequestKey(id, project) {
  // This optional archive restores bytes already identified by frozen source
  // and generated-input manifests. Its location does not change the program
  // supplied to a collector, just as moving an existing CAS object does not.
  const { sourceArchive: _sourceArchive, ...configuration } = project.configuration;
  if (project.kind !== "local")
    return keyOf(SYMBOL_ABI, "project-coverage/4", id, project.revision, configuration);
  return keyOf(SYMBOL_ABI, "project-coverage/5", id, {
    kind: "local",
    root: project.root,
    treeDigest: project.treeDigest,
    include: project.include,
    exclude: project.exclude,
    configuration,
  });
}
