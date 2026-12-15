/** Workspace-symbol strategies selected by the effective provider. */
const plans = Object.freeze({
  go: "symbols/workspace/go-workspace-symbol-plan.mjs",
  basedpyright: "symbols/workspace/python-workspace-symbol-plan.mjs",
});

export function workspaceSymbolPlanFile({ backend, protocol }) {
  if (!Object.hasOwn(plans, backend) || (backend === "go" && protocol !== "lsp")) return null;
  return plans[backend];
}

export const workspaceSymbolPlanFiles = Object.freeze(Object.values(plans));

export function selectedWorkspaceSymbolPlanFiles(providers) {
  return providers.map(workspaceSymbolPlanFile).filter(Boolean);
}
