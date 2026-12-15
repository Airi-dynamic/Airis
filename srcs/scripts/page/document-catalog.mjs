import fs from "node:fs";
import path from "node:path";
import { frozenDirectoryAtRoot } from "../../compiler/command/host/frozen-dependency-directories.mjs";
import { compareDocuments, documentIdentity } from "../../src/shared/wire/document-identity.mjs";
export { compareDocuments, documentIdentity };

export function documentMode(config, name) {
  return config.documentSettings?.[name]?.mode ?? config.mode ?? "local";
}
export function collectionPublishes(config, { all, commentReview } = {}) {
  return config.publish || (!all && commentReview === "preview" && config.previewPublish);
}
export function collectionNames(directory, { inventory } = {}) {
  const names = inventory
    ? inventory.documents(directory)
    : fs
        .readdirSync(directory, { withFileTypes: true })
        .filter((entry) => entry.isFile() && !entry.name.startsWith(".") && entry.name.endsWith(".md"))
        .map((entry) => entry.name);
  return [...names].sort(compareDocuments);
}
export function discoverCollections(source, root) {
  const found = [];
  const walk = (directory) => {
    const entries = fs
      .readdirSync(directory, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith("."));
    if (directory !== source && entries.some((entry) => entry.isFile() && entry.name.endsWith(".md")))
      found.push(directory);
    for (const entry of entries) {
      const child = path.join(directory, entry.name);
      if (entry.isDirectory() || (entry.isSymbolicLink() && root && frozenDirectoryAtRoot(child, root)))
        walk(child);
    }
  };
  if (fs.existsSync(source)) walk(source);
  return found.sort((a, b) => a.localeCompare(b));
}
export function catalogDocuments(directory, config, { inventory, audience = "local", explicit = [] } = {}) {
  return collectionNames(directory, { inventory })
    .filter((name) =>
      audience === "publish"
        ? documentMode(config, name) === "publish"
        : documentMode(config, name) !== "off" || explicit.includes(name),
    )
    .map((name) => ({
      name,
      path: path.join(directory, name),
      ...(config.pipeline === "review"
        ? { id: name.replace(/\.md$/u, ""), title: name.replace(/\.md$/u, ""), order: 0 }
        : documentIdentity(name)),
      mode: documentMode(config, name),
      sources: config.documentSettings?.[name]?.sources,
    }))
    .filter((item) =>
      audience === "publish" ? item.mode === "publish" : item.mode !== "off" || explicit.includes(item.name),
    );
}
