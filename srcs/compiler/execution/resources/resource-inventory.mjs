/** Read-only relationships and local availability. A receipt's presence is
 * deliberately not reported as verified index readiness. */
import path from "node:path";
import { readFile, realpath } from "node:fs/promises";
import {
  resourceDeclarationFile,
  resourceDirectory,
  RESOURCE_RUNTIME,
} from "../../../scripts/config/resource-layout.mjs";
import {
  resourceDeclarations,
  loadCollectionConfig,
  discoverCollectionMetadata,
  loadCacheSettings,
} from "../../../scripts/config-runtime.mjs";
import { readSymbolLock, inspectProject } from "../../symbols/symbols-projects.mjs";
import { loadExistingConfiguredIndex } from "../../symbols/configured-index.mjs";
import { withTask } from "../../../platform/task-progress.mjs";
import { catalogDocuments } from "../../../scripts/page/document-catalog.mjs";
import {
  bindingProjects,
  collectionIndexesProject,
  documentUsesSymbols,
  projectRequestKey,
  projectUsesIndex,
} from "../../symbols/symbols-contract.mjs";

const optional = (error) => {
  if (error.code === "ENOENT") return null;
  throw error;
};
function declarations(root, kind) {
  // A site with no declarations of this kind has no directory in Git.
  // Use the same owners and duplicate diagnostics as the config loader.
  return Array.from(resourceDeclarations(root, kind), ([id, value]) => ({
    id,
    value,
    declaration: path.relative(root, resourceDeclarationFile(root, kind, id)),
  })).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function projectConsumption(directory, config, bindings, projects) {
  const usage = new Map();
  for (const { name, mode } of catalogDocuments(directory, config)) {
    const binding = bindings[name];
    if (!binding) continue;
    for (const id of bindingProjects(binding)) {
      if (!usage.has(id)) usage.set(id, { project: id, indexed: [], sourceOnly: [] });
      const entry = { name, mode };
      if (config.symbols === "off" || config.pipeline === "review") entry.reason = "collection-symbols-off";
      else if (!documentUsesSymbols(config, name)) entry.reason = "document-symbols-off";
      else if (!projectUsesIndex(projects[id])) entry.reason = "project-indexing-off";
      else if (!collectionIndexesProject(config, projects[id]))
        entry.reason = "collection-source-indexing-off";
      usage.get(id)[entry.reason ? "sourceOnly" : "indexed"].push(entry);
    }
  }
  return [...usage.values()].sort((a, b) => a.project.localeCompare(b.project));
}

function indexScopeDetails(project, receipt) {
  const configuration = project.configuration;
  const providers = [
    ...(configuration.providers ?? []),
    ...(configuration.partialProviders ?? []),
    ...(configuration.clangd ? [{ backend: "clangd", ...configuration.clangd }] : []),
  ];
  return {
    configuredFiles: configuration.sourceFiles?.length ?? null,
    providers: providers.map(({ backend, scope, variants }) => {
      const { seeds, ...policy } = scope ?? {};
      return {
        backend,
        policy,
        seeds: seeds?.length ?? null,
        ...(variants ? { variants: Object.keys(variants) } : {}),
      };
    }),
    observed: receipt
      ? {
          files: receipt.counters?.sourceFiles ?? null,
          scopes: (receipt.semanticScopes ?? []).map((scope) => {
            const delivered = scope.delivered ?? [],
              external = delivered.filter((name) => name.startsWith("@dependencies/"));
            const owners = Object.create(null),
              boundaries = Object.create(null);
            for (const name of external) {
              const owner = name.split("/")[1];
              owners[owner] = (owners[owner] ?? 0) + 1;
            }
            for (const { reason, relation } of scope.boundaries ?? []) {
              const key = relation + "/" + reason;
              boundaries[key] = (boundaries[key] ?? 0) + 1;
            }
            return {
              externalPolicy: scope.externalPolicy ?? null,
              deliveryPolicy: scope.deliveryPolicy ?? "semantic-scope",
              seeds: scope.seeds?.length ?? 0,
              files: delivered.length,
              externalFiles: external.length,
              externalOwners: owners,
              boundaries,
              totals: scope.totals ?? null,
              limits: scope.limits ?? null,
            };
          }),
        }
      : null,
  };
}

export async function resourceInventory(root, { collections = [], projects = [], scope = false } = {}) {
  const site = loadCacheSettings(root),
    cache = path.join(root, site.buildCacheDir);
  const logical = await readSymbolLock(root, { hostRuntime: false });
  let lock = logical,
    runtimeError;
  try {
    lock = await readSymbolLock(root);
  } catch (error) {
    runtimeError = error.message;
  }
  const known = discoverCollectionMetadata(root).map((directory) => ({
    id: path.relative(path.join(root, "docs"), directory).split(path.sep).join("/"),
    directory,
  }));
  for (const id of collections)
    if (!known.some((row) => row.id === id || row.id.startsWith(id + "/")))
      throw Error("unknown resource collection: " + id);
  for (const id of projects)
    if (!Object.hasOwn(lock.projects, id)) throw Error("unknown resource index project: " + id);
  const consumersByProject = new Map();
  for (const [collection, { documents }] of Object.entries(lock.collections)) {
    for (const id of new Set(Object.values(documents).flatMap(bindingProjects))) {
      const consumers = consumersByProject.get(id) ?? [];
      consumers.push(collection);
      consumersByProject.set(id, consumers);
    }
  }
  const projectConsumers = projects.length
    ? new Set(projects.flatMap((id) => consumersByProject.get(id) ?? []))
    : null;
  const consumers = known
    .filter(
      (row) =>
        (projectConsumers === null || projectConsumers.has(row.id)) &&
        (!collections.length || collections.some((id) => row.id === id || row.id.startsWith(id + "/"))),
    )
    .map(({ id, directory }) => {
      const config = loadCollectionConfig(directory, root);
      const documents = lock.collections[id]?.documents ?? {};
      const bindings = Object.values(documents);
      const usage = projectConsumption(directory, config, documents, lock.projects);
      return {
        id,
        symbols: config.symbols,
        sources: (config.projectSources ?? []).map((source) => source.id),
        sourceSelections: (config.projectSources ?? []).map((source) => ({
          id: source.id,
          revision: source.revision ?? source.checkout ?? null,
          ...(source.indexing ? { indexing: source.indexing } : {}),
          dependencies: source.dependencies ?? [],
        })),
        projects: [...new Set(bindings.flatMap(bindingProjects))].sort(),
        indexProjects: usage.filter((row) => row.indexed.length).map((row) => row.project),
        ...(scope
          ? { usage: projects.length ? usage.filter((row) => projects.includes(row.project)) : usage }
          : {}),
      };
    });
  const selected = new Set(
    projects.length
      ? projects
      : collections.length
        ? consumers.flatMap((row) => (scope ? row.usage.map((item) => item.project) : row.projects))
        : Object.keys(lock.projects),
  );
  const sources = declarations(root, "sources"),
    dependencies = declarations(root, "dependencies");
  const sourceIds = new Set(
    projects.length
      ? sources
          .filter((row) =>
            projects.some((id) => {
              const project = lock.projects[id];
              return (
                project.root === (row.value.kind === "local" ? row.value.path : "PROJECTS/" + row.value.path)
              );
            }),
          )
          .map((row) => row.id)
      : consumers.flatMap((row) => row.sources),
  );
  const dependencyIds = new Set();
  const visit = (items) => {
    for (const item of items ?? []) {
      if (dependencyIds.has(item.id)) continue;
      dependencyIds.add(item.id);
      const dependency = dependencies.find((row) => row.id === item.id);
      visit(dependency?.value.dependencies);
      visit(item.dependencies);
    }
  };
  if (projects.length) {
    for (const source of sources) if (sourceIds.has(source.id)) visit(source.value.dependencies);
  } else if (collections.length) {
    const dependencyPaths = new Set();
    const visitResolved = (items) => {
      for (const item of items ?? []) {
        dependencyPaths.add(item.path);
        visitResolved(item.dependencies);
      }
    };
    for (const consumer of consumers)
      for (const source of consumer.sourceSelections) visitResolved(source.dependencies);
    for (const dependency of dependencies)
      if (dependencyPaths.has(dependency.value.path)) dependencyIds.add(dependency.id);
  }
  const describeSource = async (row, kind) => {
    const local = row.value.kind === "local";
    const view = local ? row.value.path : "PROJECTS/" + row.value.path;
    return {
      id: row.id,
      kind,
      declaration: row.declaration,
      declaredRevision: row.value.checkout ?? row.value.revision ?? null,
      url: row.value.url ?? null,
      view,
      location: await realpath(path.join(root, view)).catch(optional),
      dependencies: (row.value.dependencies ?? []).map((item) => item.id),
    };
  };
  const indexes = [];
  for (const id of [...selected].sort()) {
    const project = lock.projects[id],
      enabled = projectUsesIndex(project),
      request = enabled ? projectRequestKey(id, project) : null;
    const declaration = path.join(resourceDirectory(root, "indexes"), id + ".yaml");
    const declared = await realpath(declaration).catch(optional);
    const bytes = enabled
      ? await readFile(path.join(cache, "symbols/receipts", request + ".json"), "utf8").catch(optional)
      : null;
    const candidate = bytes === null ? null : JSON.parse(bytes);
    const receipt =
      candidate?.version === 1 &&
      candidate.project === id &&
      candidate.request === request &&
      /^[a-f0-9]{64}$/u.test(candidate.index ?? "")
        ? candidate
        : null;
    indexes.push({
      id,
      kind: project.kind ?? "git",
      declaration: declared ? path.relative(root, declaration) : null,
      origin: declared ? "authored" : "generated-lock",
      source: project.root,
      revision: project.revision ?? null,
      request,
      consumers: (consumersByProject.get(id) ?? []).sort(),
      receipt: !enabled ? "disabled" : receipt ? "present-unverified" : candidate ? "invalid" : "absent",
      index: enabled ? (receipt?.index ?? project.index ?? null) : null,
      ...(scope ? { scope: indexScopeDetails(project, receipt) } : {}),
    });
  }
  return {
    schema: "resource-inventory/1",
    root,
    consumers,
    sources: await Promise.all(
      sources
        .filter((row) => (!collections.length && !projects.length) || sourceIds.has(row.id))
        .map((row) => describeSource(row, "source")),
    ),
    dependencies: await Promise.all(
      dependencies
        .filter((row) => (!collections.length && !projects.length) || dependencyIds.has(row.id))
        .map((row) => describeSource(row, "dependency")),
    ),
    indexes,
    runtime: {
      descriptor: RESOURCE_RUNTIME,
      location: await realpath(path.join(root, RESOURCE_RUNTIME)).catch(optional),
      ...(runtimeError ? { error: runtimeError } : {}),
    },
    ...(scope
      ? {}
      : {
          maintenance: await readFile(path.join(cache, "workspace-maintenance.json"), "utf8")
            .then(JSON.parse)
            .catch(optional),
        }),
  };
}

/** Reuse the configured build's read-only source and complete-index checks. */
export async function verifyResourceIndexes(root, projects) {
  const lock = await readSymbolLock(root),
    site = loadCacheSettings(root);
  for (const id of projects) {
    const project = lock.projects[id];
    if (!project) throw Error("unknown resource index project: " + id);
    const result = await withTask(
      "核验已有索引 " + id,
      async () => {
        await inspectProject(root, id, project);
        return loadExistingConfiguredIndex({
          cache: path.join(root, site.buildCacheDir, "symbols"),
          id,
          project,
          full: true,
        });
      },
      { object: id, capability: "opaque", reason: "读取并验证已有索引的完整资源闭包" },
    );
    console.log(`index ${id} verified ${result.ref.hash}`);
  }
}
