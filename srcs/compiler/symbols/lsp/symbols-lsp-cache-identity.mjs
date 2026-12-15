import { keyOf } from "../../storage/content-identity.mjs";
/** Exact existing /9 identity: traversal and rendering do not change an LSP
 * answer at the same immutable source coordinate. Preserve this key on extract
 * so verified older raw checkpoints remain reusable, not "latest cache". */
export function lspPositionCacheIdentity({
  queryImplementation,
  directory,
  snapshot,
  language,
  configuration,
  seeds,
  pythonAuthoredSources,
  captureFormat,
}) {
  const server = configuration.server;
  const legacy = keyOf(
    "lsp-position-relations/9",
    queryImplementation,
    directory,
    snapshot.digest,
    language,
    server.sha256,
    server.sourceAsset?.sha256,
    configuration.settings,
    configuration.initializationOptions,
    configuration.environment,
    configuration.module,
    configuration.scope?.cacheImportedGoSyntax === true,
    [...seeds].sort(),
  );
  if (captureFormat !== undefined && captureFormat !== "lsp-response/1")
    throw Error("unknown position capture format");
  const existing = captureFormat ? keyOf("lsp-position-envelope-cache/1", legacy, captureFormat) : legacy;
  if (language !== "python" || configuration.scope?.cacheImportedPythonSyntax !== true) return existing;
  if (
    !Array.isArray(pythonAuthoredSources) ||
    !pythonAuthoredSources.length ||
    pythonAuthoredSources.length > 128 ||
    new Set(pythonAuthoredSources.map((s) => s.file)).size !== pythonAuthoredSources.length ||
    pythonAuthoredSources.some(
      (s) =>
        typeof s.file !== "string" ||
        s.file.startsWith("@dependencies/") ||
        s.file.startsWith("/") ||
        s.file.split("/").some((part) => !part || part === ".." || part === ".") ||
        !/\.pyi?$/u.test(s.file) ||
        !/^[a-f0-9]{64}$/u.test(s.hash ?? ""),
    )
  )
    throw Error("Python raw queries need a fixed authenticated authored AST context");
  return keyOf(
    "lsp-position-python-imported-ast/1",
    existing,
    [...pythonAuthoredSources].sort((a, b) => a.file.localeCompare(b.file)),
  );
}
/** Stateless reader RPC identity excludes traversal, normalization and display.
 * Exact frozen compilation inputs remain conservative: no unsupported per-file
 * dependency guesses and no replay of old process-local hierarchy handles. */
export function lspReaderRawCacheIdentity({
  queryImplementation,
  snapshot,
  language,
  configuration,
  capabilities,
  compilation,
}) {
  if (compilation !== undefined) {
    // A raw answer belongs to the authenticated compilation, not the reader
    // renderer, collector source code, checkout path or project alias. Unlike
    // the legacy key, this context also binds the exact authored AST open set.
    if (
      compilation?.schema !== "CompilationContext/1" ||
      compilation.inputs?.language !== language ||
      !["go", "python"].includes(language) ||
      keyOf("CompilationContext/1", compilation.inputs) !== compilation.identity
    )
      throw Error("reader raw cache requires an authenticated compilation context");
    return keyOf("lsp-reader-raw-context/1", compilation.identity, capabilities, "lsp-response/1");
  }
  const server = configuration.server;
  const existing = keyOf(
    "lsp-reader-raw-requests/1",
    queryImplementation,
    snapshot.digest,
    language,
    server.sha256,
    server.sourceAsset?.sha256,
    configuration.settings,
    configuration.initializationOptions,
    configuration.environment,
    configuration.module,
    capabilities,
  );
  // Opening an imported Python AST changes workspace references. Old closed
  // SDK null answers must not survive this explicitly different protocol.
  return language === "python" && configuration.scope?.cacheImportedPythonSyntax === true
    ? keyOf("lsp-reader-python-imported-ast/2", existing, [...(configuration.scope?.seeds ?? [])].sort())
    : existing;
}

// Only closed transcripts with reproducible source bindings can be
// reconstructed offline. JDT's class-file resolution still requires the
// live source adapter. A local transcript grants no portable position hits.
const readerAdapters = new Map([
  ["go", { language: "go", portable: true }],
  ["basedpyright", { language: "python", portable: true }],
  ["rust", { language: "rust", portable: false }],
  ["vue-language-server", { language: "vue", portable: false }],
]);
export function offlineReaderAdapter({ backend, language, protocol }) {
  const adapter = readerAdapters.get(backend);
  if (!adapter || (language !== undefined && adapter.language !== language)) return;
  if (backend === "go" && protocol !== "lsp") return;
  return adapter;
}
