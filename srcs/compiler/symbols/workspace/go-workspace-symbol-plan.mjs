/** gopls v0.17.1 returns nil for workspace/symbol("") and caps a response
 * at 100. Query native authored outline names instead; outlines are query
 * seeds ONLY, never search answers. Upstream BSD-3-Clause:
 * https://github.com/golang/tools/blob/gopls/v0.17.1/gopls/internal/golang/workspace_symbol.go
 */
import { reviewedGoSourceBuild } from "../go/go-source-build-identity.mjs";
export const GO_WORKSPACE_SYMBOL_STRATEGY = "gopls-authored-outline-names/1";
export const GO_WORKSPACE_SYMBOL_QUERY_LIMIT = 128;
// Both binaries use the same upstream workspace_symbol implementation. The
// docs.12 build changes compiler/linker boundary navigation, not search. Keep
// exact version/hash pairs: a matching version alone is never admission.
const reviewedTools = new Set([
  // File-batch dispatch changes neither authored outlines nor workspace_symbol.
  "v0.17.1+docs.upstream-file-batch.13:5babc7b4751c8ca608b91d7e4f72f0fb9c682be16ef3543f59126b3afbd2b52c",
  "v0.17.1+docs.file-batch.13:cde5594c6186543c31ccc95b0396e07cd0ca9f0d30e3e6d0eec3a8674149721b",
  "v0.17.1:9d43e87dbaff7b378489ff28feaf877d8c7e939a894513868ddebe9ae878507d",
  // Rebuilt from authenticated upstream modules with source-built Go 1.23.4.
  "v0.17.1:a49aa9d25098a08a7907fabfa9a6865e06d1a049df28b8707a59f7ef69ce8f81",
  // Same authenticated upstream version, rebuilt on the development host.
  "v0.17.1:76b97d418519610c4d35ce3e4e77ae505db473ab5ab174eca18bf86585520b06",
  "v0.17.1+docs.error-method.12:38161bd3273c93eecaca31a5cf8c5805c9bce3e75e6e28420fe4e8be8cd8419b",
  // Source rebuild: all production files match the prior native-12 inventory
  // after gofmt; only five test files are absent from the rebuilt source tree.
  "v0.17.1+docs.error-method.12:343bdaac806d0ea6eb7357d8a61e9d0136029afe54593ea1d89c606f7635d2c9",
]);
export function goWorkspaceSymbolPlanFor(configuration) {
  if (configuration.backend !== "go" || configuration.language !== "go" || configuration.protocol !== "lsp")
    return null;
  if (
    (!reviewedTools.has(configuration.server?.version + ":" + configuration.server?.sha256) &&
      !reviewedGoSourceBuild(configuration.server)) ||
    !configuration.server.command?.endsWith("/gopls")
  )
    throw Error("Go workspace-symbol strategy requires the exact reviewed gopls v0.17.1 service");
  return async ({ query, registry, selected, capabilities }) => {
    if (!capabilities.documentSymbolProvider)
      throw Error("Go nonempty symbol search requires negotiated native document symbols");
    const names = new Set(),
      documentSymbols = new Map();
    const walk = (items) => {
      if (!Array.isArray(items)) throw Error("invalid native Go document symbols");
      for (const item of items) {
        if (
          typeof item?.name !== "string" ||
          !item.name.length ||
          item.name.length > 1024 ||
          !Number.isSafeInteger(item.kind)
        )
          throw Error("invalid native Go symbol query seed");
        // Plain names remain gopls queries, including Unicode and receiver syntax.
        // Do not synthesize locations or strip a receiver by text heuristics.
        names.add(item.name);
        if (item.children !== undefined) walk(item.children);
      }
    };
    for (const name of selected) {
      const items =
        (await query("textDocument/documentSymbol", { textDocument: { uri: registry.uri(name) } })) ?? [];
      walk(items);
      documentSymbols.set(name, items);
    }
    const sorted = [...names].sort(),
      queries = sorted.slice(0, GO_WORKSPACE_SYMBOL_QUERY_LIMIT);
    return {
      queries,
      documentSymbols,
      scope: GO_WORKSPACE_SYMBOL_STRATEGY,
      serviceResultLimit: 100,
      querySeedCount: sorted.length,
      querySeedLimit: GO_WORKSPACE_SYMBOL_QUERY_LIMIT,
      querySeedsOmitted: sorted.length - queries.length,
      reason:
        "Bounded nonempty native workspace searches seeded by authored native outline names; gopls workspace/build filters and its 100-result response cap remain explicit. Omitted seeds are not queried; this is not an exhaustive SDK or live fuzzy-search catalogue.",
    };
  };
}
