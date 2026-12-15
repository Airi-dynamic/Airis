import fs from "node:fs";
import path from "node:path";
import { bindingProjects } from "./symbols-contract.mjs";
import { loadCollectionConfig } from "../../scripts/config-runtime.mjs";
import { collectionNames, discoverCollections } from "../../scripts/page/document-catalog.mjs";

export function readSymbolInventoryCollections(root, source, lock) {
  const record = (id, directory, documents) => ({
    ...loadCollectionConfig(directory, root),
    id,
    directory,
    documents,
  });
  const collections = discoverCollections(source, root).map((directory) =>
    record(path.relative(source, directory).split(path.sep).join("/"), directory, collectionNames(directory)),
  );

  // The framework ships producers even for sites without their sample data.
  // A site binding declares a generated collection before its files exist.
  const manifest = path.join(root, "srcs/playground/collections.json");
  if (fs.existsSync(manifest))
    for (const [id, resource] of Object.entries(JSON.parse(fs.readFileSync(manifest, "utf8")))) {
      if (!Object.hasOwn(lock.collections, id) || collections.some((collection) => collection.id === id))
        continue;
      collections.push(record(id, path.join(root, resource.directory), Object.values(resource.documents)));
    }
  return collections;
}

/** The lock describes current document consumers, including paused collections.
 * Historical source evidence belongs to source-lock archives, not live projects. */
export function symbolInventoryDiagnostics(lock, collections) {
  const diagnostics = [],
    used = new Set(),
    revisions = new Map();
  const known = new Map(collections.map((collection) => [collection.id, collection]));
  const declared = new Map();
  for (const collection of collections)
    for (const source of collection.projectSources ?? []) {
      if (source.kind === "local") continue;
      const root = "PROJECTS/" + source.path;
      if (!declared.has(root)) declared.set(root, new Set());
      const versions = declared.get(root);
      versions.add(source.revision ?? source.checkout);
      for (const rule of Object.values(collection.documentSettings ?? {})) {
        const revision = rule.preSourceRevisions?.[source.id];
        if (revision) versions.add(revision);
      }
    }
  for (const [id, binding] of Object.entries(lock.collections)) {
    const collection = known.get(id);
    if (
      !collection ||
      (!["required", "optional"].includes(collection.symbols) && !collection.projectSources?.length)
    ) {
      diagnostics.push(`${id}: symbol binding has no current symbol-enabled collection`);
      continue;
    }
    const documents = new Set(collection.documents);
    for (const [name, document] of Object.entries(binding.documents)) {
      if (!documents.has(name)) {
        diagnostics.push(`${id}/${name}: stale document binding`);
        continue;
      }
      const explicit = collection.documentSettings?.[name]?.preSourceRevisions;
      if (Boolean(explicit) !== Boolean(document.preOnly))
        diagnostics.push(`${id}/${name}: PRE source declaration differs from locked binding`);
      for (const project of bindingProjects(document)) {
        used.add(project);
        const value = lock.projects[project];
        const source = collection.projectSources?.find((item) => "PROJECTS/" + item.path === value?.root);
        if (source && value.revision !== (explicit?.[source.id] ?? source.revision ?? source.checkout))
          diagnostics.push(`${id}/${name}: locked source differs from declared Git revision`);
      }
    }
  }
  for (const collection of collections) {
    if (collection.symbols !== "required") continue;
    for (const name of collection.documents)
      if (!lock.collections[collection.id]?.documents[name])
        diagnostics.push(`${collection.id}/${name}: missing source binding`);
  }
  for (const [id, project] of Object.entries(lock.projects)) {
    if (!used.has(id)) {
      diagnostics.push(`${id}: unused locked project`);
      continue;
    }
    if (project.kind === "local") continue;
    const previous = revisions.get(project.root);
    if (
      previous &&
      previous.revision !== project.revision &&
      !(
        declared.get(project.root)?.has(previous.revision) &&
        declared.get(project.root)?.has(project.revision)
      )
    )
      diagnostics.push(`${project.root}: mixed revisions in ${previous.id} and ${id}`);
    else revisions.set(project.root, { id, revision: project.revision });
  }
  return diagnostics;
}

/** Current site policy is separate from historical readers, which must remain
 * able to verify an explicitly selected old Git object. */
export function collectionSourceRevisionDiagnostics(collection) {
  const diagnostics = [];
  for (const source of collection.projectSources ?? []) {
    if (source.kind === "local") continue;
    const revisions = collection.repositories
      ? collection.repositories
          .filter((repository) => repository.path === source.path)
          .map((repository) => repository.commit)
      : (collection.revisions ?? [])
          .filter(
            (revision) =>
              collection.documentSettings?.[revision.entry]?.preSourceRevisions?.[source.id] !==
              revision.commit,
          )
          .map((revision) => revision.commit);
    const selected = source.revision ?? source.checkout;
    if (revisions.some((revision) => revision !== selected))
      diagnostics.push(`${source.id}: 文档基线必须与所选版本 ${selected} 一致`);
    if (source.commits.length !== 1 || source.commits[0] !== source.checkout)
      diagnostics.push(`${source.id}: commits 只保留当前统一版本 ${source.checkout}`);
  }
  return diagnostics;
}
