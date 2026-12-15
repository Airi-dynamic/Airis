/** A document batch must not replace the site's mutable search/version files.
 * Derive its names before rendering, from the exact selected build recipe.
 * Semantic collection is unaffected: these are presentation-only identities. */
import path from "node:path";
import { keyOf } from "../../storage/content-identity.mjs";

function namespaced(name, identity) {
  if (
    typeof name !== "string" ||
    name.includes("\\") ||
    name.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw Error("invalid document batch metadata path");
  const parsed = path.posix.parse(name);
  return path.posix.join(parsed.dir, `${parsed.name}.batch-${identity}${parsed.ext}`);
}

export function documentReleaseResources(scope, { collections, algorithm, site }) {
  if (!scope) return null;
  if (
    scope.schema !== "DocumentBuildScope/1" ||
    !scope.documents?.length ||
    keyOf([...scope.collections].sort()) !== keyOf(collections.map((row) => row.id).sort()) ||
    !algorithm ||
    collections.some((row) => !row.input)
  )
    throw Error("document batch metadata requires an exact selected build recipe");
  const identity = keyOf(
    "DocumentReleaseResources/1",
    scope,
    collections.map(({ id, input }) => ({ id, input })).sort((a, b) => a.id.localeCompare(b.id)),
    algorithm,
    site.indexFile,
    site.releaseFile,
    site.portal.version,
    site.portal.release,
  );
  return {
    schema: "DocumentReleaseResources/1",
    identity,
    documents: [...scope.documents],
    collections: [...scope.collections],
    indexFile: namespaced(site.indexFile, identity),
    releaseFile: namespaced(site.releaseFile, identity),
  };
}

/** Prior generations can remain in CAS, but cannot accumulate in this output
 * inventory or be mistaken for current batch metadata by an uploader. */
export function retainDocumentRootOutputs(outputs, previous) {
  const result = { ...outputs };
  if (previous) {
    delete result[previous.indexFile];
    delete result[`${previous.indexFile}.js`];
    delete result[previous.releaseFile];
  }
  return result;
}

export function validateDocumentReleaseResources(scope, resources, site) {
  if (
    scope?.schema !== "DocumentBuildScope/1" ||
    !Array.isArray(scope.documents) ||
    !scope.documents.length ||
    !Array.isArray(scope.collections) ||
    !scope.collections.length ||
    resources?.schema !== "DocumentReleaseResources/1" ||
    !/^[a-f0-9]{64}$/u.test(resources.identity ?? "") ||
    keyOf(resources.documents) !== keyOf(scope.documents) ||
    keyOf(resources.collections) !== keyOf(scope.collections) ||
    scope.documents.some(
      (name) =>
        typeof name !== "string" ||
        !name.endsWith(".md") ||
        name.includes("\\") ||
        name.split("/").some((part) => !part || part === "." || part === ".."),
    ) ||
    new Set(scope.documents).size !== scope.documents.length ||
    keyOf([...new Set(scope.documents.map((name) => path.posix.dirname(name)))].sort()) !==
      keyOf(scope.collections) ||
    resources.indexFile !== namespaced(site.indexFile, resources.identity) ||
    resources.releaseFile !== namespaced(site.releaseFile, resources.identity)
  )
    throw Error("document publication requires matching isolated metadata and exact document scope");
  return resources;
}
