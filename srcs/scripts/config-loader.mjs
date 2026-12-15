/** Command entry for the shared configuration readers and writers. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bindingProjects, validateSymbolLock } from "../compiler/symbols/symbols-contract.mjs";
import {
  collectionSourceRevisionDiagnostics,
  readSymbolInventoryCollections,
  symbolInventoryDiagnostics,
} from "../compiler/symbols/symbol-inventory.mjs";
import { collectionIncluded } from "./config/collection-selection.mjs";
import { configError as fail } from "./config/config-error.mjs";
import { discoverCollections } from "./page/document-catalog.mjs";
import {
  COLLECTION_CONFIG_NAME,
  collectionMetadataDirectories,
  identifier,
  loadCacheSettings,
  loadCollectionConfig,
  loadCountSettings,
  loadProjectConfig,
  loadProjectSettings,
  only,
  projectRootFrom,
  readDeclaredMajor,
  readVersionState,
  readYaml,
  resourceDeclarations,
  writeVersionState,
} from "./config-runtime.mjs";

function collectionRecords(
  root,
  config,
  { metadata, all, explicit, included = [], projects = [], dependencies = [] },
) {
  const source = path.join(root, config.site.srcRoot),
    collectionId = (directory) => path.relative(source, directory).split(path.sep).join("/");
  const directories = metadata
    ? collectionMetadataDirectories(source, root)
    : discoverCollections(source, root);
  const rows = directories.map((directory) => ({ id: collectionId(directory), directory })),
    excluded = config.collections?.excludeDefault;
  const selected = rows.filter(
    ({ id }) =>
      (all || included.includes(id) || collectionIncluded(id, { excluded, explicit })) &&
      (!explicit.length || explicit.some((prefix) => id === prefix || id.startsWith(prefix + "/"))),
  );
  const load = (row) => ({ ...row, config: loadCollectionConfig(row.directory, root) });
  const records = selected.map(load);
  if (!all && !explicit.length && excluded?.length && (projects.length || dependencies.length)) {
    const selectedIds = new Set(records.map(({ id }) => id));
    records.push(
      ...rows
        .filter(({ id }) => !selectedIds.has(id))
        .filter(excludedSourceSelector(root, records, projects, dependencies))
        .map(load),
    );
    records.sort((a, b) => a.directory.localeCompare(b.directory));
  }
  return records;
}

function excludedSourceSelector(root, records, projects, dependencies) {
  const sources = records.flatMap((record) => record.config.projectSources ?? []),
    missingDependencies = new Set(
      dependencies.filter(
        (name) =>
          !sources.some((source) => matchesDependency(source.dependencies, (item) => item.path === name)),
      ),
    );
  const lockFile = path.join(root, "symbols.lock.json");
  const lock =
    projects.length && fs.existsSync(lockFile) ? JSON.parse(fs.readFileSync(lockFile, "utf8")) : {};
  const missingProjects = new Set(
    projects.filter((id) => {
      const project = lock.projects?.[id];
      const sourcePath =
        project?.kind === "local" ? project.root : (project?.root?.replace(/^PROJECTS\//u, "") ?? id);
      return !sources.some(
        (source) =>
          source.path === sourcePath &&
          (!project?.revision ||
            source.checkout === project.revision ||
            source.commits?.includes(project.revision)),
      );
    }),
  );

  // A frozen binding can locate a project without loading unrelated collections.
  // Exact authored source/dependency paths also support direct physical selectors.
  const physicalProjects = new Set(
    [...missingProjects].filter((id) => !Object.hasOwn(lock.projects ?? {}, id)),
  );
  const dependencyIds = missingDependencies.size
    ? new Set(
        [...resourceDeclarations(root, "dependencies")]
          .filter(([, declaration]) => missingDependencies.has(declaration.path))
          .map(([id]) => id),
      )
    : new Set();
  const sourcesById = new Map();
  if (physicalProjects.size || dependencyIds.size)
    for (const [id, source] of resourceDeclarations(root, "sources")) {
      const project = physicalProjects.has(source.path);
      if (project || matchesDependency(source.dependencies, (item) => dependencyIds.has(item.id)))
        sourcesById.set(id, project);
    }
  return (row) => {
    const bindings = Object.values(lock.collections?.[row.id]?.documents ?? {});
    if (bindings.some((binding) => bindingProjects(binding).some((id) => missingProjects.has(id))))
      return true;
    if (!sourcesById.size) return false;
    const file = path.join(row.directory, COLLECTION_CONFIG_NAME);
    return (readYaml(file).sources ?? []).some((usage) => {
      const project = sourcesById.get(typeof usage === "string" ? usage : usage.id);
      return project !== undefined && (project || usage.dependencies !== false);
    });
  };
}

function matchesDependency(items, matches) {
  return (items ?? []).some((item) => matches(item) || matchesDependency(item.dependencies, matches));
}

async function main() {
  const [command, argument] = process.argv.slice(2);
  const root = ["project-sources", "cache-directory"].includes(command)
    ? process.cwd()
    : projectRootFrom(process.cwd());
  if (command === "settings") process.stdout.write(JSON.stringify(loadProjectSettings(root)) + "\n");
  else if (command === "counts") process.stdout.write(JSON.stringify(loadCountSettings(root)) + "\n");
  else if (command === "cache-directory")
    process.stdout.write(JSON.stringify(loadCacheSettings(root).buildCacheDir) + "\n");
  else if (command === "project" || command === "validate-project") {
    const value = command === "project" ? loadProjectConfig(root) : JSON.parse(fs.readFileSync(0, "utf8"));
    const errors = (await import("./project-config.mjs")).validateProjectConfig(value);
    if (errors.length) throw Error(errors.join("\n"));
    if (command === "project") process.stdout.write(JSON.stringify(value) + "\n");
  } else if (command === "version") process.stdout.write(JSON.stringify(readVersionState(root)) + "\n");
  else if (command === "declared-major") process.stdout.write(JSON.stringify(readDeclaredMajor(root)) + "\n");
  else if (command === "write-version") {
    /* srcs/ops/version.py 决定 major 怎么动，YAML 怎么长由这里说了算：全局只有这一处
       写配置，Python 侧不需要（也不应该）有第二套 YAML 语义。 */
    if (!argument) throw new Error("write-version 需要 JSON 参数");
    const state = JSON.parse(argument);
    only(state, ["major"], "write-version", "状态");
    writeVersionState(root, state);
    process.stdout.write(JSON.stringify(readDeclaredMajor(root)) + "\n");
  } else if (command === "collections" || command === "project-sources") {
    const provisioning = command === "project-sources";
    const args = process.argv.slice(3),
      explicit = [],
      included = [],
      projects = [],
      dependencies = [];
    let all = false,
      metadata = provisioning,
      storageRoot = root;
    for (let index = 0; index < args.length; index++) {
      if (args[index] === "--all") all = true;
      else if (args[index] === "--metadata") metadata = true;
      else if (args[index] === "--collection")
        explicit.push(identifier(args[++index], "collections", "--collection"));
      else if (provisioning && args[index] === "--include-collection")
        included.push(identifier(args[++index], "project-sources", "--include-collection"));
      else if (provisioning && args[index] === "--project" && args[index + 1]) projects.push(args[++index]);
      else if (provisioning && args[index] === "--dependency" && args[index + 1])
        dependencies.push(args[++index]);
      else if (provisioning && args[index] === "--storage-root" && args[index + 1])
        storageRoot = path.resolve(args[++index]);
      else throw Error("collections 仅接受 --all、--metadata 或 --collection ID");
    }
    const config = metadata ? loadProjectSettings(root) : loadProjectConfig(root);
    const records = collectionRecords(root, config, {
      metadata,
      all,
      explicit,
      included,
      projects,
      dependencies,
    });
    const value = provisioning
      ? {
          collections: records,
          buildCacheDir: (storageRoot === root ? config.site : loadCacheSettings(storageRoot)).buildCacheDir,
        }
      : records;
    process.stdout.write(JSON.stringify(value) + "\n");
  } else if (command === "collection") {
    if (!argument) throw new Error("collection 命令需要集合目录或 id");
    const directory = path.isAbsolute(argument) ? argument : path.join(root, "docs", argument);
    process.stdout.write(JSON.stringify(loadCollectionConfig(directory, root)) + "\n");
  } else if (command === "validate") {
    const config = loadProjectConfig(root);
    const source = path.join(root, config.site.srcRoot);
    const lock = validateSymbolLock(
      JSON.parse(fs.readFileSync(path.join(root, "symbols.lock.json"), "utf8")),
    );
    const collections = readSymbolInventoryCollections(root, source, lock);
    for (const collection of collections) {
      const errors = collectionSourceRevisionDiagnostics(collection);
      if (errors.length) fail(path.join(collection.directory, COLLECTION_CONFIG_NAME), errors.join("; "));
    }
    const diagnostics = symbolInventoryDiagnostics(lock, collections);
    if (diagnostics.length) throw Error(diagnostics.join("\n"));
    process.stdout.write("配置有效\n");
  } else
    throw new Error(
      "用法: config-loader.mjs project|counts|collections|collection <id>|validate|version|declared-major|write-version <json>",
    );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
