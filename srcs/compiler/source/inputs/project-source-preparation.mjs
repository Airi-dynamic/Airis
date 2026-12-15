/** Restore declared Git inputs at the writable origin, before freezing them. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { runCommand } from "../../../platform/process.mjs";
import { cachePath } from "../../storage/cache/cache-layout.mjs";
import { frozenCommandOrigin } from "../../command/inputs/command-input-origin.mjs";
import { acquireCommandInputLock } from "../../command/inputs/command-acquisition-lock.mjs";
import { loadCollectionConfig } from "../../../scripts/config-runtime.mjs";
import {
  catalogDocuments,
  collectionPublishes,
  discoverCollections,
} from "../../../scripts/page/document-catalog.mjs";
import { collectionIncluded, selectCollections } from "../../../scripts/config/collection-selection.mjs";
import { documentBuildScope, selectedDocumentNames } from "../../document/document-build-scope.mjs";
import {
  bindingProjects,
  documentUsesSymbols,
  collectionIndexesProject,
  symbolMode,
  validateSymbolLock,
} from "../../symbols/symbols-contract.mjs";
import { sourcesEnabled } from "../../document/title/collection-checks.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { inspectProject } from "../../symbols/symbols-projects.mjs";

const sourcePreparations = new Map();
export async function ensureConfiguredProjectSources(root, id, project) {
  // Recursive snapshot capture shares restoration by pinned source inputs.
  const key = keyOf(
    root,
    id,
    project.kind ?? "git",
    project.root,
    project.revision ?? null,
    project.treeDigest ?? null,
    project.include ?? null,
    project.exclude ?? null,
  );
  if (!sourcePreparations.has(key)) {
    const work = (async () => {
      if (project.kind === "local") return inspectProject(root, id, project);
      await prepareProjectSources(root, id, { configuredIndex: true });
      await inspectProject(root, id, project);
    })().catch((error) => {
      sourcePreparations.delete(key);
      throw error;
    });
    sourcePreparations.set(key, work);
    while (sourcePreparations.size > 128) sourcePreparations.delete(sourcePreparations.keys().next().value);
  }
  return sourcePreparations.get(key);
}

export async function prepareProjectSources(
  root,
  id,
  { directOnly = false, configuredIndex = false, capture = false, signal, environment = process.env } = {},
) {
  const selection = ["--project", id];
  if (directOnly) selection.push("--direct-only");
  if (configuredIndex) selection.push("--configured-index");
  await synchronize(root, selection, {
    capture,
    signal,
    environment,
  });
}

export async function prepareSourceRepositories(
  root,
  projects,
  { capture = false, signal, environment = process.env } = {},
) {
  if (!projects.length) return;
  await synchronize(root, ["--source-only", ...projects.flatMap((id) => ["--project", id])], {
    capture,
    signal,
    environment,
  });
}

/** Restore exact Git evidence and return selected index producers from one
 * authored catalog. Source evidence remains necessary when indexes are off. */
export async function prepareBuildSources(root, options, config, { signal, environment = process.env }) {
  if (options.verifyOnly) return [];
  const source = environment[config.build.env.sourceRoot]
    ? path.resolve(environment[config.build.env.sourceRoot])
    : path.resolve(root, config.site.srcRoot);
  const explicit = options.collections ?? [];
  const scope = documentBuildScope(options);
  const ids = selectCollections(
    discoverCollections(source, root).map((directory) =>
      path.relative(source, directory).split(path.sep).join("/"),
    ),
    { excluded: config.collections?.excludeDefault, explicit },
  );
  const sourceProjects = new Set(),
    includedCollections = new Set(),
    indexProjects = new Set(),
    prepareIndexes =
      options.symbols !== "off" && options.semanticAdmission === "configured" && !options.candidateSymbolLock;
  let lock;
  for (const id of ids) {
    if (explicit.length && !explicit.includes(id)) continue;
    if (scope && !scope.collections.includes(id)) continue;
    const directory = path.join(source, id);
    const collection = loadCollectionConfig(directory, root);
    if (options.audience === "publish" && !collectionPublishes(collection, options)) {
      if (explicit.includes(id)) {
        if (options.commentReview === "preview") throw Error(`集合 ${id} 没有 PRE 发布入口`);
        throw Error(`集合 ${id} 不参与当前发布范围；仅预发布的集合请显式指定并使用 PRE=1`);
      }
      continue;
    }
    const needsSources = sourcesEnabled(collection) && collection.projectSources?.length;
    const needsIndex =
      prepareIndexes &&
      !(
        collection.mode === "off" &&
        !explicit.includes(id) &&
        !Object.values(collection.documentSettings ?? {}).some((rule) => rule.mode && rule.mode !== "off")
      ) &&
      collection.pipeline !== "review" &&
      symbolMode(collection, options.symbols) !== "off";
    if (!needsSources && !needsIndex) continue;
    const names = catalogDocuments(directory, collection, {
      audience: options.audience,
      explicit: (options.documents ?? [])
        .filter((name) => path.posix.dirname(name) === id)
        .map((name) => path.posix.basename(name)),
    }).map((row) => row.name);
    if (!needsSources && options.audience === "publish" && !names.length) continue;
    const selected = selectedDocumentNames(scope, id, names);
    if (!selected.length) continue;
    if (needsSources && !collectionIncluded(id, { excluded: config.collections?.excludeDefault }))
      includedCollections.add(id);
    lock ??= validateSymbolLock(JSON.parse(await readFile(path.join(root, "symbols.lock.json"))));
    for (const name of selected) {
      const binding = lock.collections[id]?.documents[name];
      if (binding) {
        const symbols = needsIndex && documentUsesSymbols(collection, name);
        for (const project of bindingProjects(binding)) {
          if (needsSources && lock.projects[project]?.kind !== "local") sourceProjects.add(project);
          if (symbols && collectionIndexesProject(collection, lock.projects[project]))
            indexProjects.add(project);
        }
      } else if (needsSources) {
        for (const project of collection.projectSources)
          if (project.kind !== "local") sourceProjects.add(project.path);
      }
    }
  }
  if (sourceProjects.size)
    await synchronize(
      root,
      [
        "--source-only",
        ...[...includedCollections].sort().flatMap((id) => ["--include-collection", id]),
        ...[...sourceProjects].sort().flatMap((id) => ["--project", id]),
      ],
      {
        signal,
        environment,
      },
    );
  return [...indexProjects].sort();
}

/** Restore declared index resources whose pinned repositories a consumer names
 * before any document selects them, such as the Python SDK projections frozen
 * into an index runtime asset. One invocation validates every declaration. */
export async function prepareIndexResources(root, dependencies, { signal, environment = process.env } = {}) {
  if (!dependencies.length) return;
  await synchronize(
    root,
    dependencies.flatMap((dependency) => [
      "--dependency",
      dependency.startsWith("PROJECTS/") ? dependency.slice("PROJECTS/".length) : dependency,
    ]),
    { signal, environment },
  );
}

async function synchronize(root, selection, { capture = false, signal, environment }) {
  const origin = (await frozenCommandOrigin(root)) ?? root;
  const release = await acquireCommandInputLock(
    path.join(cachePath(origin, "projects"), "source-sync.lock"),
    { signal },
  );
  try {
    signal?.throwIfAborted();
    await runCommand(
      "python3",
      [
        path.join(root, "srcs/ops/project_sources.py"),
        "sync",
        "--root",
        origin,
        "--input-root",
        root,
        "--no-report",
        ...selection,
      ],
      environment,
      { cwd: origin, capture, signal, forwardSignals: true },
    );
  } catch (error) {
    if (capture && error.commandOutput) process.stderr.write(error.commandOutput + "\n");
    throw error;
  } finally {
    await release();
  }
}
