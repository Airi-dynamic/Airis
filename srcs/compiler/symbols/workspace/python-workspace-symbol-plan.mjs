/** basedpyright v1.31.0 deliberately rejects an empty workspace-symbol query.
 * Seed bounded native searches from native authored document-symbol names;
 * outlines only choose queries and NEVER become workspace search answers.
 * Upstream (MIT): packages/pyright-internal/src/languageService/workspaceSymbolProvider.ts
 * https://github.com/DetachHead/basedpyright/blob/v1.31.0/packages/pyright-internal/src/languageService/workspaceSymbolProvider.ts
 */
export const PYTHON_WORKSPACE_SYMBOL_STRATEGY = "basedpyright-authored-outline-initials/1";
export const PYTHON_WORKSPACE_SYMBOL_QUERY_LIMIT = 128;
const SHA = "f200762078eb9880faf421a5b30f9ef3055b1d85c6f10780d75db4da8d8499f1";

export function pythonWorkspaceSymbolPlanFor(configuration) {
  if (configuration.backend !== "basedpyright" || configuration.language !== "python") return null;
  if (
    configuration.server?.version !== "1.31.0" ||
    configuration.server.sha256 !== SHA ||
    !configuration.server.command?.endsWith("/node_modules/basedpyright/langserver.index.js")
  )
    throw Error("Python workspace-symbol strategy requires the exact reviewed basedpyright 1.31.0 service");
  return async ({ query, registry, selected, capabilities }) => {
    if (!capabilities.documentSymbolProvider)
      throw Error("Python nonempty symbol search requires negotiated native document symbols");
    const initials = new Set(),
      documentSymbols = new Map();
    const walk = (items) => {
      if (!Array.isArray(items)) throw Error("invalid native Python document symbols");
      for (const item of items) {
        if (typeof item?.name !== "string" || !item.name.length || !Number.isSafeInteger(item.kind))
          throw Error("invalid native Python symbol query seed");
        const initial = [...item.name][0];
        // Upstream StringUtils.isPatternInSymbol folds case. ASCII folding is
        // locale-independent; do not assume a client locale for Unicode names.
        initials.add(/^[A-Z]$/u.test(initial) ? initial.toLowerCase() : initial);
        if (initials.size > PYTHON_WORKSPACE_SYMBOL_QUERY_LIMIT)
          throw Error("Python workspace-symbol query budget exhausted; no complete result");
        if (item.children !== undefined) walk(item.children);
      }
    };
    for (const name of selected) {
      const values = await query("textDocument/documentSymbol", {
        textDocument: { uri: registry.uri(name) },
      });
      const items = values ?? [];
      walk(items);
      documentSymbols.set(name, items);
    }
    return {
      queries: [...initials].sort(),
      documentSymbols,
      scope: PYTHON_WORKSPACE_SYMBOL_STRATEGY,
      reason:
        "Bounded nonempty native workspace searches seeded by authored native outline initials; service user-code filtering and selected authored scope remain explicit, not an exhaustive SDK catalogue",
    };
  };
}
