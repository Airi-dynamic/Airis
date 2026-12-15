import fs from "node:fs";
import path from "node:path";
import { InputSnapshot } from "../../../compiler/storage/dependencies/inputs.mjs";

export const COMMENT_AUDIT_INPUT_POLICY = "comment-audit-inputs/3";

/** Keep optional source mappings in the same generation as document bytes.
 * The dependency observer already handles absent files; do not invent a
 * second hash or timestamp cache for sidecars. */
export function createCommentAuditInputs(root) {
  const snapshot = new InputSnapshot({}, { full: true });
  const optional = new Map();
  const metadataSnapshot = {
    async text(file) {
      const observed = (await snapshot.dependencies.describe(file)).value?.hash ?? null;
      if (optional.has(file) && optional.get(file) !== observed)
        throw Error(`source metadata changed during audit: ${file}`);
      optional.set(file, observed);
      // Preserve ENOENT so readDocumentSources can represent an absent mapping.
      // The negative observation above must still be checked at commit time.
      return snapshot.text(file);
    },
  };
  async function finish() {
    const inputs = {},
      inputChanges = [];
    for (const [file, record] of Object.entries(snapshot.records)) {
      inputs[path.relative(root, file)] = record.hash;
      try {
        await snapshot.capture(file);
      } catch (error) {
        inputChanges.push({ file: path.relative(root, file), error: error.message });
      }
    }
    for (const [file, observed] of optional) {
      if (observed !== null) continue;
      const relative = path.relative(root, file);
      inputs[relative] = null;
      try {
        if ((await snapshot.dependencies.describe(file)).value !== null)
          throw Error(`source metadata appeared during audit: ${file}`);
      } catch (error) {
        inputChanges.push({ file: relative, error: error.message });
      }
    }
    return { inputPolicy: COMMENT_AUDIT_INPUT_POLICY, inputs, inputChanges };
  }
  return { snapshot, metadataSnapshot, finish };
}

/** Fix the authored scope before reading bytes and recheck directory membership
 * at the end. A stable set of read file hashes cannot detect a missing chapter
 * which appears after enumeration. Explicit scopes ignore unrelated additions. */
export function createCommentAuditScope(root, { documents = [], collections = [], includeCollection } = {}) {
  const explicit = documents.map((file) => path.resolve(root, file));
  const requestedCollections = new Set(collections);
  const relative = (file) => path.relative(root, file);
  const selected = (file) =>
    (!requestedCollections.size ||
      requestedCollections.has(path.dirname(relative(file)).slice("docs/".length))) &&
    (explicit.length ||
      !includeCollection ||
      includeCollection(path.dirname(relative(file)).slice("docs/".length)));
  const walk = (directory) =>
    fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      if (entry.name.startsWith(".")) return [];
      const file = path.join(directory, entry.name);
      return entry.isDirectory() ? walk(file) : file.endsWith(".md") ? [file] : [];
    });
  const discover = () =>
    [
      ...new Set(
        explicit.length ? explicit.filter((file) => fs.existsSync(file)) : walk(path.join(root, "docs")),
      ),
    ]
      .filter(selected)
      .sort();
  const files = discover();
  const description = Object.freeze({
    mode: explicit.length
      ? "explicit-documents"
      : requestedCollections.size
        ? "collections"
        : includeCollection
          ? "filtered-default"
          : "all-authored",
    count: files.length,
    documents: Object.freeze(files.map(relative)),
  });
  return {
    files: Object.freeze(files),
    description,
    validate() {
      try {
        const after = new Set(discover()),
          before = new Set(files);
        const added = [...after].filter((file) => !before.has(file)).map(relative);
        const removed = [...before].filter((file) => !after.has(file)).map(relative);
        return added.length || removed.length
          ? [{ file: "docs", error: "audited document inventory changed", added, removed }]
          : [];
      } catch (error) {
        return [{ file: "docs", error: "cannot revalidate authored inventory: " + error.message }];
      }
    },
  };
}
