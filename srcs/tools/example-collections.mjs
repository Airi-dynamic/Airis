/** Collections that own an example directory (collection.yaml `examples:`). */
import path from "node:path";
import {
  discoverCollectionMetadata,
  loadCollectionConfig,
  loadProjectSettings,
} from "../scripts/config-runtime.mjs";

export function parseCollectionArgs(args, flags, usage) {
  const collections = [],
    options = new Set();
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--collection" && args[i + 1]) collections.push(args[++i]);
    else if (flags.includes(args[i])) options.add(args[i]);
    else throw Error(usage);
  }
  return { collections, options };
}

/** Selected collections must declare examples; without a selection, every declaring collection. */
export function exampleCollections(root, selected = []) {
  const source = path.join(root, loadProjectSettings(root).site.srcRoot);
  const found = discoverCollectionMetadata(root).map((directory) => ({
    id: path.relative(source, directory).split(path.sep).join("/"),
    directory,
    config: loadCollectionConfig(directory, root),
  }));
  for (const id of selected) if (!found.some((item) => item.id === id)) throw Error(`未知集合: ${id}`);
  const chosen = found.filter((item) =>
    selected.length ? selected.includes(item.id) : item.config.exampleRoot,
  );
  for (const item of chosen)
    if (!item.config.exampleRoot) throw Error(`集合 ${item.id} 未在 collection.yaml 声明 examples`);
  return chosen;
}
