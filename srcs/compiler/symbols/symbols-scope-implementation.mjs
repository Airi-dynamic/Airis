/** Semantic scope decides which facts to collect. This inventory identifies
 * the implementation that produced them, including non-JavaScript tools. */
import { readFile } from "node:fs/promises";
import { keyOf } from "../storage/content-identity.mjs";

/** Shared request/conversion changes remain conservative; pure language
 * helpers must not invalidate another language's completed captures. */
export function semanticScopeBackend(configuration) {
  const backend = configuration?.backend;
  if (backend === "clangd" || backend === "typescript") return backend;
  if (backend === "go" && configuration.protocol === "lsp") return "lsp-go";
  return (
    { rust: "lsp-rust", java: "lsp-java", basedpyright: "lsp-python", "vue-language-server": "lsp-vue" }[
      backend
    ] ?? "lsp"
  );
}
const languageHelpers = {
  rust: [],
  go: [
    "symbols/go/gopls-workspace.mjs",
    "symbols/go/gopls-file-batch.mjs",
    "symbols/go/go-project-build-files.mjs",
    "symbols/go/symbols-go-diagnostic-preflight.mjs",
    "symbols/go/symbols-go-builtin-position.mjs",
    "symbols/go/go-syntax-document-barrier.mjs",
    "symbols/go/go-source-build-identity.mjs",
    "symbols/go/go-authored-syntax-batch.mjs",
    "symbols/workspace/go-workspace-symbol-plan.mjs",
  ],
  python: [
    "symbols/python/python-source-diagnostic-policy.mjs",
    "symbols/workspace/python-workspace-symbol-plan.mjs",
    "symbols/python/python-imported-syntax-lease.mjs",
  ],
  java: [
    "symbols/java/symbols-jdt-reader-sources.mjs",
    "symbols/java/symbols-jdt-source-preflight.mjs",
    "symbols/lsp/symbols-lsp-query-journal.mjs",
  ],
  vue: ["symbols/typescript/symbols-vue-context.mjs"],
};

const common = [
  "symbols/symbols-scope-implementation.mjs",
  "symbols/symbols-scope.mjs",
  "symbols/semantic-candidate-budget.mjs",
];
const lsp = [
  "symbols/providers/symbols-native.mjs",
  "symbols/lsp/symbols-lsp-native.mjs",
  "symbols/lsp/symbols-lsp-position-reader.mjs",
  "symbols/lsp/symbols-lsp.mjs",
  "symbols/lsp/symbols-lsp-errors.mjs",
  "symbols/lsp/symbols-lsp-position-response.mjs",
  "symbols/symbols-semantic-identity.mjs",
  "symbols/lsp/symbols-lsp-hover.mjs",
  "symbols/lsp/symbols-lsp-cache-identity.mjs",
  "symbols/lsp/reader/symbols-lsp-reader.mjs",
  "symbols/lsp/symbols-lsp-source-coordinates.mjs",
  "symbols/lsp/reader/symbols-lsp-reader-response.mjs",
  "symbols/lsp/reader/symbols-lsp-reader-cache.mjs",
  "symbols/lsp/reader/symbols-lsp-reader-replay.mjs",
  "symbols/reader/symbols-reader-complete-cache.mjs",
  "symbols/workspace/native-workspace-symbol-plan.mjs",
  "symbols/lsp/reader/symbols-lsp-reader-native.mjs",
  "symbols/lsp/symbols-lsp-sources.mjs",
  "symbols/providers/symbols-input-seal.mjs",
  "symbols/providers/symbols-query-cache.mjs",
  "symbols/symbols-toolchain.mjs",
  "symbols/providers/symbols-language-candidates.mjs",
  "symbols/providers/semantic-candidates.py",
  "symbols/symbols-mapping.mjs",
];
const typescript = [
  "symbols/providers/symbols-native.mjs",
  "symbols/providers/symbols-query-cache.mjs",
  "symbols/symbols-toolchain.mjs",
  "symbols/typescript/symbols-typescript.mjs",
  "symbols/typescript/symbols-typescript-scoped.mjs",
  "symbols/typescript/symbols-tsserver.mjs",
  "symbols/typescript/tsserver-frozen.mjs",
  "symbols/typescript/tsserver-5.9.3.patch",
  "symbols/typescript/symbols-tsserver-index.mjs",
  "symbols/typescript/symbols-tsserver-cache-identity.mjs",
  "symbols/typescript/symbols-tsserver-frozen-paths.mjs",
  "symbols/typescript/symbols-tsserver-answers.mjs",
  "symbols/reader/symbols-position-scope.mjs",
  "symbols/providers/symbols-input-seal.mjs",
  "symbols/symbols-mapping.mjs",
];
const clangd = [
  "symbols/clangd/clangd-authored-domain.mjs",
  "symbols/clangd/symbols-clangd-scoped.mjs",
  "symbols/clangd/clangd-query-scheduling.mjs",
  "symbols/clangd/symbols-clangd-file-session.mjs",
  "symbols/clangd/clangd-native-toolchain.mjs",
  "symbols/clangd/clangd17-reader-contract.mjs",
  "symbols/clangd/symbols-clangd-reader.mjs",
  "symbols/clangd/symbols-clangd-reader-sessions.mjs",
  "symbols/lsp/reader/symbols-lsp-reader.mjs",
  "symbols/lsp/reader/symbols-lsp-reader-native.mjs",
  "symbols/lsp/reader/symbols-lsp-reader-cache.mjs",
  "symbols/lsp/reader/symbols-lsp-reader-response.mjs",
  "symbols/lsp/reader/symbols-lsp-reader-replay.mjs",
  "symbols/lsp/reader/symbols-lsp-reader-evidence.mjs",
  "symbols/lsp/symbols-lsp-source-coordinates.mjs",
  "symbols/lsp/symbols-lsp-sources.mjs",
  "symbols/reader/symbols-reader-complete-cache.mjs",
  "symbols/reader/symbols-reader-capture.mjs",
  "symbols/clangd/symbols-clangd.mjs",
  "symbols/clangd/clangd-bazel.mjs",
  "symbols/clangd/clangd-command-audit.mjs",
  "symbols/lsp/symbols-lsp.mjs",
  "symbols/clangd/symbols-clangd-lexical.mjs",
  "symbols/clangd/clangd-lexical.py",
  "symbols/clangd/clangd-protobuf-cmake.mjs",
];

export function scopeImplementationFiles(backend = "all") {
  if (backend === "clangd") return [...common, ...clangd];
  if (backend === "typescript") return [...common, ...typescript];
  if (backend.startsWith("lsp-")) {
    const language = backend.slice(4);
    if (!Object.hasOwn(languageHelpers, language)) throw Error("unknown native language fingerprint");
    return [...common, ...lsp, ...languageHelpers[language]];
  }
  // A provider without a specific LSP language keeps the conservative union.
  // The separate clangd producer selects its own list above.
  const providers = [...common, ...lsp, ...Object.values(languageHelpers).flat()];
  return backend === "lsp" ? providers : [...new Set([...providers, ...typescript])];
}

export async function scopeImplementationFingerprint(backend = "all", read = readFile) {
  return keyOf(
    await Promise.all(
      scopeImplementationFiles(backend).map(async (name) => [
        name,
        await read(new URL("../" + name, import.meta.url), "utf8"),
      ]),
    ),
  );
}
