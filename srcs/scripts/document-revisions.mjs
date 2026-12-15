/** Explicit documentation milestones; never inferred from the working tree HEAD. */
import fs from "node:fs";
import path from "node:path";
import { COLLECTION_CONFIG_NAME, loadCollectionConfig } from "./config-runtime.mjs";

export { COLLECTION_CONFIG_NAME };

import { resolveDocumentRevisions } from "./authoring/source/document-revision-contract.mjs";
export {
  validateDocumentRevisions,
  validateCollectionRevisions,
  resolveDocumentRevisions,
} from "./authoring/source/document-revision-contract.mjs";

/** 集合是「直接含 Markdown 的目录」，可以嵌在分组目录下（`team/main`），所以
 * 一级 iterdir 会漏掉它们。这里只关心声明了版本的集合：带 Markdown 的目录
 * 就是集合，读它的 collection.yaml，否则继续往里找（分组目录本身不是集合）。 */
function collectionConfigs(srcRoot) {
  const found = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const child = path.join(directory, entry.name);
      const configFile = path.join(child, COLLECTION_CONFIG_NAME);
      const documents = fs.readdirSync(child).filter((name) => name.endsWith(".md"));
      if (documents.length && fs.existsSync(configFile)) {
        found.push({ id: path.relative(srcRoot, child).split(path.sep).join("/"), configFile });
      } else {
        walk(child);
      }
    }
  };
  walk(srcRoot);
  return found;
}

/** Aggregate revision records across every source-backed collection. Entries are
 * rebased to srcRoot-relative paths (<collection>/<relative>) for the renderer. */
export function collectCollectionRevisions(srcRoot, defaultBranch = "master") {
  const revisions = [];
  for (const { id, configFile } of collectionConfigs(srcRoot)) {
    const config = loadCollectionConfig(path.dirname(configFile));
    let block;
    try {
      block = resolveDocumentRevisions(config, defaultBranch, { requireSourceBaseline: true });
    } catch (error) {
      throw new Error(`${configFile}: ${error.message}`, { cause: error });
    }
    for (const revision of block) revisions.push({ ...revision, entry: `${id}/${revision.entry}` });
  }
  return revisions;
}

export function documentRevisionOptions(config, projectRoot, sourceRoot) {
  const srcRoot = path.resolve(projectRoot, config.site?.srcRoot ?? "docs");
  const defaultBranch = config.collections?.defaultBranch ?? "master";
  const commitAbbrevLen = config.collections?.commitAbbrevLen;
  return {
    sourceRoot: sourceRoot ?? srcRoot,
    revisions: collectCollectionRevisions(srcRoot, defaultBranch),
    defaultBranch,
    commitAbbrevLen,
  };
}

export function assertRevisionEntries({ sourceRoot, revisions }) {
  for (const { entry } of revisions) {
    const file = path.join(sourceRoot, entry);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile())
      throw new Error(`版本记录的入口文件不存在: ${entry}`);
  }
}
