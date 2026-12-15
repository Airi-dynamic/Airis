#!/usr/bin/env node
/** Project inventory and lock preflight. Never chooses revisions or starts a language server. */
import { ensureProgress } from "../platform/task-progress.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inventoryProjects, inspectProject, readSymbolLock } from "./symbols/symbols-projects.mjs";
import {
  bindingProjects,
  collectionIndexesProject,
  documentUsesSymbols,
} from "./symbols/symbols-contract.mjs";
import {
  readSymbolInventoryCollections,
  symbolInventoryDiagnostics,
  collectionSourceRevisionDiagnostics,
} from "./symbols/symbol-inventory.mjs";
import { loadExistingConfiguredIndex } from "./symbols/configured-index.mjs";
import { validateHistoricalBinding } from "./symbols/symbols-history.mjs";
import { atomicWrite } from "./storage/store.mjs";
import { projectConfig, projectRootPath } from "../scripts/project-config.mjs";
import {
  discoverSourceCollections,
  collectionConfig,
  collectionDocuments,
} from "../scripts/authoring/source/source-collections.mjs";

export function parseSymbolOptions(argv) {
  const options = { collections: [], inventory: false, full: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--inventory") options.inventory = true;
    else if (arg === "--full") options.full = true;
    else if (arg === "--collection" || arg === "--output") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw Error(`missing value for ${arg}`);
      if (arg === "--collection") options.collections.push(value);
      else options.output = path.resolve(process.env.AIRI_DOCS_CALLER_ROOT || process.cwd(), value);
    } else throw Error(`unknown symbol-check option: ${arg}`);
  }
  options.collections = [...new Set(options.collections)].sort();
  if (options.inventory && (options.collections.length || options.full))
    throw Error("--inventory surveys repositories only; do not combine it with collection/index validation");
  return options;
}

export async function checkSymbols(
  options,
  {
    root = projectRootPath,
    source = path.join(root, projectConfig.site.srcRoot),
    cache = path.join(root, projectConfig.site.buildCacheDir, "symbols"),
  } = {},
) {
  if (options.inventory) return inventoryProjects(root);
  const scoped = options.collections.length > 0;
  const known = discoverSourceCollections(source, { explicit: options.collections });
  const selected = scoped
    ? options.collections
    : known.filter((id) => (collectionConfig(source, id).pipeline ?? "document") === "document");
  for (const id of selected) {
    if (!known.includes(id)) throw Error(`unknown collection: ${id}`);
    if ((collectionConfig(source, id).pipeline ?? "document") !== "document")
      throw Error(`${id}: review symbol navigation is outside this release`);
  }
  const lock = await readSymbolLock(root);
  const inventory = scoped ? [] : readSymbolInventoryCollections(root, source, lock);
  const projects = new Set(),
    sourceOnly = new Set(),
    diagnostics = scoped ? [] : symbolInventoryDiagnostics(lock, inventory);
  for (const id of selected) {
    const config = collectionConfig(source, id);
    if (scoped)
      diagnostics.push(...collectionSourceRevisionDiagnostics(config).map((message) => `${id}: ${message}`));
    const binding = lock.collections[id];
    if (!binding) {
      if (config.symbols === "off") continue;
      diagnostics.push(`${id}: missing collection bindings`);
      continue;
    }
    const documents = collectionDocuments(path.join(source, id));
    for (const name of documents) {
      const document = binding.documents[name];
      if (!document && config.symbols !== "off")
        diagnostics.push(`${id}/${name}: missing exact source binding (or explicit example classification)`);
      else if (document)
        for (const project of bindingProjects(document)) {
          (config.symbols !== "off" &&
          documentUsesSymbols(config, name) &&
          collectionIndexesProject(config, lock.projects[project])
            ? projects
            : sourceOnly
          ).add(project);
          try {
            validateHistoricalBinding({
              root,
              directory: path.join(source, id),
              config,
              document: name,
              project: lock.projects[project],
            });
          } catch (error) {
            diagnostics.push(`${id}/${name}: ${error.message}`);
          }
        }
    }
    for (const name of Object.keys(binding.documents))
      if (!documents.includes(name)) diagnostics.push(`${id}/${name}: stale document binding`);
  }
  for (const collection of inventory)
    diagnostics.push(
      ...collectionSourceRevisionDiagnostics(collection).map((message) => `${collection.id}: ${message}`),
    );
  const inspected = [];
  for (const id of [...projects].sort()) {
    const project = lock.projects[id];
    try {
      const info = await inspectProject(root, id, project);
      inspected.push(info);
      const index = await loadExistingConfiguredIndex({ cache, id, project, full: options.full });
      info.index = index.ref.hash;
      info.coverage = index.value.coverage;
    } catch (error) {
      diagnostics.push(`${id}: ${error.message}`);
    }
  }
  return {
    version: 1,
    kind: "symbol-preflight",
    ok: diagnostics.length === 0,
    collections: selected,
    projects: inspected,
    ...(sourceOnly.size
      ? { sourceOnlyProjects: [...sourceOnly].filter((id) => !projects.has(id)).sort() }
      : {}),
    diagnostics,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await ensureProgress(import.meta.url, "检查静态索引");
  try {
    const options = parseSymbolOptions(process.argv.slice(2));
    const result = await checkSymbols(options);
    if (options.output) await atomicWrite(options.output, JSON.stringify(result, null, 2) + "\n");
    console.log(JSON.stringify(result, null, 2));
    if (result.ok === false || result.projects?.some((project) => project.error)) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
