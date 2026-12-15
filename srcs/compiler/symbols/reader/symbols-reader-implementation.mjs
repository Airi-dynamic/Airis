/** Conversion dependencies only; no language service or raw-query cache identity. */
import { fileURLToPath } from "node:url";
import { keyOf } from "../../storage/content-identity.mjs";
import { expandProviderContexts } from "../providers/symbols-provider-contexts.mjs";
import { semanticModuleClosure } from "../../semantic/evidence/semantic-module-closure.mjs";
import { selectedWorkspaceSymbolPlanFiles } from "../workspace/workspace-symbol-plan-files.mjs";
const common = Object.freeze([
  "symbols/reader/symbols-reader-features.mjs",
  "symbols/reader/symbols-reader-highlight-positions.mjs",
  "symbols/reader/symbols-reader-hierarchy-positions.mjs",
  "symbols/reader/symbols-reader-range-policy.mjs",
  "symbols/reader/symbols-reader-audit.mjs",
  "symbols/reader/symbols-reader-name-index.mjs",
]);
const tsserver = Object.freeze([
  "symbols/typescript/symbols-tsserver-reader.mjs",
  "symbols/typescript/symbols-tsserver-reader-cache.mjs",
]);
const lsp = Object.freeze([
  "symbols/lsp/reader/symbols-lsp-reader.mjs",
  "symbols/lsp/reader/symbols-lsp-reader-cache.mjs",
  "symbols/lsp/reader/symbols-lsp-reader-replay.mjs",
  "symbols/lsp/reader/symbols-lsp-reader-native.mjs",
  "symbols/lsp/symbols-lsp-sources.mjs",
  "symbols/providers/symbols-provider-reader-normalize.mjs",
  "symbols/reader/symbols-reader-offline-normalize.mjs",
]);
function readerImplementationFilesFor(configuration, providers, workspaceSymbolPlans, layer) {
  if (!["delivery", "capture"].includes(layer)) throw Error("invalid reader implementation layer");
  const clangd = Boolean(configuration.clangd?.options?.readerFeatures);
  if (!providers.length && !clangd) return [];
  const files = new Set(layer === "delivery" ? common : []);
  if (clangd) files.add("symbols/clangd/symbols-clangd-reader.mjs");
  if (providers.some((provider) => provider.backend === "typescript"))
    for (const name of tsserver) files.add(name);
  if (providers.some((provider) => provider.backend !== "typescript"))
    for (const name of lsp) files.add(name);
  if (providers.some((provider) => provider.backend === "java"))
    files.add("symbols/java/symbols-jdt-reader-sources.mjs");
  if (providers.some((provider) => provider.backend === "basedpyright"))
    files.add("symbols/python/python-imported-syntax-lease.mjs");
  for (const file of workspaceSymbolPlans) files.add(file);
  return [...files].sort();
}

function readerProviders(configuration) {
  return expandProviderContexts(configuration)
    .map(({ provider }) => provider)
    .filter((provider) => Boolean(provider.options?.readerFeatures));
}

export async function readerImplementationFingerprint(configuration, { read, layer = "delivery" } = {}) {
  const providers = readerProviders(configuration);
  const workspaceSymbolPlans = selectedWorkspaceSymbolPlanFiles(providers);
  const files = readerImplementationFilesFor(configuration, providers, workspaceSymbolPlans, layer);
  if (!files.length) return undefined;
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  const closure = await semanticModuleClosure(
    files.map((name) => "srcs/compiler/" + name),
    {
      root,
      workspaceSymbolPlans,
      ...(read
        ? {
            read: (name) =>
              read(name.startsWith("srcs/compiler/") ? name.slice("srcs/compiler/".length) : name),
          }
        : {}),
      packageLocks: ["srcs/package-lock.json"],
    },
  );
  return keyOf("native-reader-conversion-dependencies/2", layer, closure.identity);
}
/** Capture normalization excludes packing/search/visualization converters.
 * Editing those modules repacks a graph, never invalidates provider answers. */
export const readerCaptureImplementationFingerprint = (configuration, options = {}) =>
  readerImplementationFingerprint(configuration, { ...options, layer: "capture" });
