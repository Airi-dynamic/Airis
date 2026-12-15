/** Reader-only dispatch. Language helpers are loaded only for the actual
 * service; raw plan strategy is an explicit protocol-query identity. */
import { workspaceSymbolPlanFile } from "./workspace-symbol-plan-files.mjs";

const workspaceSymbolPlans = Object.freeze({
  "symbols/workspace/go-workspace-symbol-plan.mjs": {
    language: "go",
    load: () => import("./go-workspace-symbol-plan.mjs"),
    create: ({ goWorkspaceSymbolPlanFor, GO_WORKSPACE_SYMBOL_STRATEGY }, configuration) => ({
      plan: goWorkspaceSymbolPlanFor(configuration),
      strategy: GO_WORKSPACE_SYMBOL_STRATEGY,
    }),
  },
  "symbols/workspace/python-workspace-symbol-plan.mjs": {
    language: "python",
    load: () => import("./python-workspace-symbol-plan.mjs"),
    create: ({ pythonWorkspaceSymbolPlanFor, PYTHON_WORKSPACE_SYMBOL_STRATEGY }, configuration) => ({
      plan: pythonWorkspaceSymbolPlanFor(configuration),
      strategy: PYTHON_WORKSPACE_SYMBOL_STRATEGY,
    }),
  },
});

export async function nativeWorkspaceSymbolPlanFor(configuration) {
  const file = workspaceSymbolPlanFile(configuration);
  if (!file) return null;
  const registration = workspaceSymbolPlans[file];
  if (configuration.language !== registration.language) return null;
  return registration.create(await registration.load(), configuration);
}
