/** Index build choices are readable project declarations. The lock is their frozen materialization. */
import path from "node:path";
import { resourceDirectory } from "../../scripts/config/resource-layout.mjs";
import { readdir, readFile } from "node:fs/promises";
import { parseDeclaredYaml } from "../../scripts/config/yaml-reader.mjs";
import { loadCollectionConfig } from "../../scripts/config-runtime.mjs";
import { discoverCollections, collectionNames } from "../../scripts/page/document-catalog.mjs";
import { documentUsesSymbols } from "../symbols/symbols-contract.mjs";

export async function materializeIndexDeclarations(root, lock) {
  const directory = resourceDirectory(root, "indexes");
  const names = await readdir(directory).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const name of names.filter((name) => name.endsWith(".yaml")).sort())
    lock.projects[name.slice(0, -5)] = parseDeclaredYaml(await readFile(path.join(directory, name), "utf8"));
  for (const dir of discoverCollections(path.join(root, "docs"), root)) {
    const config = loadCollectionConfig(dir, root);
    if (config.checks?.sources === false || !config.projectSources?.length) continue;
    const collection = path.relative(path.join(root, "docs"), dir).split(path.sep).join("/");
    for (const name of collectionNames(dir)) {
      if (lock.collections[collection]?.documents[name]) continue;
      const selected = config.documentSettings?.[name]?.sources;
      const sources = config.projectSources.filter((source) => !selected || selected.includes(source.id));
      const sourceOnly = config.symbols === "off" || !documentUsesSymbols(config, name);
      const candidates = sources.map((source) => {
        const local = source.kind === "local",
          target = local ? source.path : "PROJECTS/" + source.path,
          revision =
            config.documentSettings?.[name]?.preSourceRevisions?.[source.id] ??
            source.revision ??
            source.checkout;
        const found = Object.entries(lock.projects).filter(
          ([, project]) =>
            project.root === target && (local ? project.kind === "local" : project.revision === revision),
        );
        if (found.length === 1) return { source, project: found[0][0] };
        if (found.length || (!sourceOnly && source.indexing !== "off")) return null;
        const project = local ? source.id : `${source.id}-${revision.slice(0, 8)}`;
        if (Object.hasOwn(lock.projects, project)) return null;
        return {
          source,
          project,
          declaration: {
            root: target,
            ...(local
              ? { kind: "local", include: source.include, ...(source.exclude && { exclude: source.exclude }) }
              : { revision }),
            indexing: "off",
            configuration: {},
          },
        };
      });
      // Only exact, unique source choices can become bindings. Existing source maintenance reports unresolved cases.
      if (!candidates.length || candidates.some((value) => !value)) continue;
      for (const { project, declaration } of candidates) {
        if (!declaration) continue;
        if (declaration.kind === "local") {
          const { localTreeDigest } = await import("../symbols/symbols-local-snapshot.mjs");
          declaration.treeDigest = await localTreeDigest(root, declaration);
        }
        lock.projects[project] = declaration;
      }
      const settings = config.documentSettings?.[name] ?? {};
      const restricted = settings.preSourceRevisions ? { preOnly: true } : {};
      const base = {
        ...restricted,
        sourceBase: settings.sourceBase ?? ".",
        aliases: settings.sourceAliases ?? {},
      };
      lock.collections[collection] ??= { documents: {} };
      lock.collections[collection].documents[name] =
        candidates.length === 1
          ? { project: candidates[0].project, ...base }
          : {
              ...restricted,
              sources: candidates.map(({ source, project }) => ({
                prefix: source.path,
                project,
                sourceBase: ".",
              })),
            };
    }
  }
  return lock;
}
