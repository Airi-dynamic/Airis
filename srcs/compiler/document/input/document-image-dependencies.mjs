import path from "node:path";
import { keyOf } from "../../storage/content-identity.mjs";

/** Unknown legacy evidence falls back to the global inventory once. Missing
 * referenced files are explicit nulls: deleting an image cannot reuse its HTML. */
export function imageInventoryKey(root, entries) {
  return keyOf(
    [...entries]
      .map(([file, hash]) => [path.relative(root, file).split(path.sep).join("/"), hash])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}
export function validImageDependencyEvidence(document, frontKey, evidence) {
  return (
    evidence?.version === 1 &&
    evidence.sourceHash === document.hash &&
    evidence.frontKey === frontKey &&
    Array.isArray(evidence.paths) &&
    evidence.paths.every((name) => typeof name === "string")
  );
}
export function documentImageKey(document, evidence, { frontKey, hashes, fallback }) {
  if (!validImageDependencyEvidence(document, frontKey, evidence)) return fallback;
  return keyOf(
    "document-images/1",
    evidence.paths.map((name) => [
      name,
      hashes.get(path.resolve(path.dirname(document.sourcePath), name)) ?? null,
    ]),
  );
}
export function imageDependencyEvidence(document, frontKey, paths) {
  return Array.isArray(paths) ? { version: 1, sourceHash: document.hash, frontKey, paths } : null;
}
