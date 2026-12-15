/** Exact real-document compilation for an isolated artifact, never an implicit
 * partial replacement of the committed site. Publication needs its own batch. */
import path from "node:path";
import { realpath } from "node:fs/promises";
import { keyOf } from "../storage/content-identity.mjs";

export function documentBuildScope(options) {
  if (!options.documents?.length) return null;
  if (
    !Array.isArray(options.documents) ||
    options.documents.some(
      (name) =>
        typeof name !== "string" ||
        !name.endsWith(".md") ||
        name.includes("\\") ||
        name.includes("\0") ||
        name.split("/").length < 2 ||
        name.split("/").some((part) => !part || part === "." || part === ".."),
    )
  )
    throw Error("document selection needs exact collection-relative Markdown paths");
  const candidatePreview =
    options.semanticAdmission === "development" &&
    /^config\/semantic-candidates\/[A-Za-z0-9][A-Za-z0-9._-]*\.json$/u.test(
      options.candidateSymbolLock ?? "",
    );
  if (
    (!candidatePreview && !["locked", "configured"].includes(options.semanticAdmission)) ||
    options.retryIndex
  )
    throw Error("document selection requires fixed source inputs");
  if (options.verifyOnly)
    throw Error("verify an isolated document artifact with --verify-only and no new document selection");
  const documents = [...new Set(options.documents)].sort();
  const collections = [...new Set(documents.map((name) => path.posix.dirname(name)))].sort();
  if (options.collections?.length && keyOf([...options.collections].sort()) !== keyOf(collections))
    throw Error("document and collection selections disagree");
  return {
    schema: "DocumentBuildScope/1",
    documents,
    collections,
    publication: candidatePreview
      ? "development-preview-not-publishable"
      : "requires-explicit-document-batch",
  };
}
export function assertDocumentBuildOutput(scope, { output, primaryOutput, previous, verifyOnly = false }) {
  if (scope && path.resolve(output) === path.resolve(primaryOutput))
    throw Error(
      "document selection requires a separate AIRI_COMPILER_OUTPUT_ROOT; primary site is untouched",
    );
  if (!verifyOnly && previous && keyOf(previous.documentScope ?? null) !== keyOf(scope))
    throw Error("document selection differs from this artifact; choose a separate output directory");
}
export async function assertDocumentBuildDirectory(scope, options) {
  if (!scope) return;
  assertDocumentBuildOutput(scope, options);
  const output = path.resolve(options.output);
  let ancestor = output;
  for (;;) {
    try {
      const actual = path.resolve(await realpath(ancestor), path.relative(ancestor, output));
      if (actual !== output) throw Error("document artifact output must not use symbolic links");
      return;
    } catch (error) {
      if (error.code !== "ENOENT" || path.dirname(ancestor) === ancestor) throw error;
      ancestor = path.dirname(ancestor);
    }
  }
}
export function selectedDocumentNames(scope, collection, available) {
  if (!scope) return available;
  const names = scope.documents
    .filter((name) => path.posix.dirname(name) === collection)
    .map((name) => path.posix.basename(name));
  if (!names.length || names.some((name) => !available.includes(name)))
    throw Error(
      "unknown selected document in " +
        collection +
        ": " +
        names.filter((name) => !available.includes(name)).join(", "),
    );
  return names;
}
export function assertNoImplicitDocumentPublication(receipt) {
  if (receipt?.documentScope !== undefined)
    throw Error(
      "isolated document artifact requires explicit document-batch publication; it cannot replace a complete site",
    );
}
