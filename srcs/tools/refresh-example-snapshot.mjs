#!/usr/bin/env node
/** Explicit invalidation of collection-owned example projects, without replacing historical bindings. */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { localTreeDigest } from "../compiler/symbols/symbols-snapshot.mjs";
import { validateSymbolLock } from "../compiler/symbols/symbols-contract.mjs";
import { atomicWrite } from "../compiler/storage/store.mjs";
import { exampleCollections, parseCollectionArgs } from "./example-collections.mjs";

export async function refreshExampleSnapshots(root, { write = false, collections = [] } = {}) {
  const file = path.join(root, "symbols.lock.json"),
    before = await fs.readFile(file, "utf8");
  const lock = validateSymbolLock(JSON.parse(before)),
    results = [],
    refreshed = [];
  for (const { id, config } of exampleCollections(root, collections)) {
    const project = lock.projects[config.exampleSource];
    if (!project || project.kind !== "local" || project.root !== config.exampleRoot)
      throw Error(`${id}: ${config.exampleSource} 不是集合声明的本地示例项目`);
    const treeDigest = await localTreeDigest(root, project),
      prior = project.treeDigest;
    if (prior !== treeDigest) {
      project.treeDigest = treeDigest;
      delete project.index; // A stale success pointer must never address the new source tree.
      refreshed.push([project, treeDigest]);
    }
    results.push({
      collection: id,
      project: config.exampleSource,
      changed: prior !== treeDigest,
      previous: prior,
      treeDigest,
      indexRebuildRequired: prior !== treeDigest,
    });
  }
  if (refreshed.length) {
    validateSymbolLock(lock);
    if (write) {
      if ((await fs.readFile(file, "utf8")) !== before) throw Error("symbol lock changed concurrently");
      for (const [project, treeDigest] of refreshed)
        if ((await localTreeDigest(root, project)) !== treeDigest)
          throw Error("example input changed while refreshing its snapshot");
      await atomicWrite(file, JSON.stringify(lock, null, 2) + "\n");
    }
  }
  return { write, projects: results };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { collections, options } = parseCollectionArgs(
    process.argv.slice(2),
    ["--write"],
    "usage: refresh-example-snapshot.mjs [--write] [--collection ID]...",
  );
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  console.log(
    JSON.stringify(
      await refreshExampleSnapshots(root, { write: options.has("--write"), collections }),
      null,
      2,
    ),
  );
}
