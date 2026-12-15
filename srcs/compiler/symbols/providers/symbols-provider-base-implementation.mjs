/** Basic position semantics must not depend on advanced-reader conversion.
 * Keep shared preparation, transport, source binding and coordinate code. */
import { offlineReaderAdapter } from "../lsp/symbols-lsp-cache-identity.mjs";
import { readFile } from "node:fs/promises";
import { scopeImplementationFiles, semanticScopeBackend } from "../symbols-scope-implementation.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
const readerOnly = new Set([
  "symbols/lsp/reader/symbols-lsp-reader.mjs",
  "symbols/lsp/reader/symbols-lsp-reader-response.mjs",
  "symbols/lsp/reader/symbols-lsp-reader-cache.mjs",
  "symbols/lsp/reader/symbols-lsp-reader-replay.mjs",
  "symbols/reader/symbols-reader-complete-cache.mjs",
  "symbols/workspace/python-workspace-symbol-plan.mjs",
  "symbols/workspace/native-workspace-symbol-plan.mjs",
  "symbols/workspace/go-workspace-symbol-plan.mjs",
]);
export function supportsIndependentReaderBase(configuration) {
  return Boolean(configuration.options?.readerFeatures && offlineReaderAdapter(configuration));
}
export function providerBaseImplementationFiles(configuration) {
  if (!supportsIndependentReaderBase(configuration))
    throw Error("provider has no independent offline reader base");
  // Native orchestration and reader-native input preparation remain shared:
  // changing either conservatively invalidates the basic semantic layer.
  return scopeImplementationFiles(semanticScopeBackend(configuration)).filter(
    (name) => !readerOnly.has(name),
  );
}
export async function providerBaseImplementationFingerprint(configuration, { read = readFile } = {}) {
  const files = providerBaseImplementationFiles(configuration);
  return keyOf(
    "native-basic-position-implementation/1",
    await Promise.all(
      files.map(async (name) => [name, await read(new URL("../../" + name, import.meta.url), "utf8")]),
    ),
  );
}
