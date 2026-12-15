import { nativeWorkspaceSymbolPlanFor } from "./native-workspace-symbol-plan.mjs";
const legacy = "service-empty-query-catalog";
/** Interpret an authenticated LSP transcript, not an unverified current
 * service default. Old recipes omitted protocol/strategy: their actual
 * requests choose a compatibility plan which MUST pass exact full replay.
 * New recipes persist the explicit strategy. No answers are synthesized. */
export async function capturedWorkspaceSymbolPlan(configuration, raw, declared) {
  if (!Array.isArray(raw)) throw Error("missing captured workspace query plan");
  const requests = raw.filter((row) => row.method === "workspace/symbol");
  if (requests.some((row) => typeof row.params?.query !== "string"))
    throw Error("invalid captured workspace query");
  const nonempty = requests.some((row) => row.params.query.length > 0);
  if (declared !== undefined && typeof declared !== "string")
    throw Error("invalid declared workspace strategy");
  if (declared === legacy || (declared === undefined && !nonempty)) {
    if (nonempty) throw Error("declared empty workspace plan differs from original requests");
    return { strategy: legacy, plan: null, recovered: declared === undefined };
  }
  // This function's callers only handle recorded LSP responses. A missing
  // protocol in OfflineReaderRecipe/1 never selects the legacy native Go
  // compiler adapter or a new compilation context.
  const selected = await nativeWorkspaceSymbolPlanFor({
    ...configuration,
    ...(configuration.backend === "go" ? { protocol: configuration.protocol ?? "lsp" } : {}),
  });
  if (!selected || (declared !== undefined && selected.strategy !== declared))
    throw Error("unregistered captured workspace-symbol strategy");
  return { ...selected, recovered: declared === undefined };
}
