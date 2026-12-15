/** Optional module/platform orchestration. Single-context indexes never call
 * this module and therefore do not depend on its selected variant backends. */
export function partialContextImplementationFiles(configuration) {
  if (
    configuration.providers?.length ||
    !configuration.partialProviders?.some((provider) => provider.variants !== undefined)
  )
    return [];
  return [
    "symbols/providers/symbols-partial-context-dispatch.mjs",
    "symbols/providers/symbols-provider-contexts.mjs",
    configuration.goContextMode === "independent-module-platform"
      ? "symbols/go/symbols-independent-go-contexts.mjs"
      : "symbols/providers/symbols-partial-go-variants.mjs",
  ];
}

export async function dispatchPartialGoContexts(
  {
    cache,
    id,
    project,
    snapshot,
    implementation,
    started,
    projectionAbi,
    verifyClosure,
    buildSourceWindows,
    tolerateFailures = false,
    refreshAdapters = false,
  },
  {
    loadIndependent = () => import("../go/symbols-independent-go-contexts.mjs"),
    loadVariants = () => import("./symbols-partial-go-variants.mjs"),
  } = {},
) {
  if (!partialContextImplementationFiles(project.configuration).length)
    throw Error("partial Go context dispatcher requires declared variants");
  if (project.configuration.goContextMode === "independent-module-platform") {
    const { prebuildIndependentGoContexts } = await loadIndependent();
    return prebuildIndependentGoContexts({
      cache,
      id,
      project,
      snapshot,
      implementation,
      started,
      projectionAbi,
      verifyClosure,
      buildContext: ({ project: child, snapshot }) =>
        buildSourceWindows({
          cache,
          id,
          project: child,
          snapshot,
          started,
          tolerateFailures,
          refreshAdapters,
        }),
    });
  }
  const { prebuildPartialGoVariants } = await loadVariants();
  return prebuildPartialGoVariants({
    cache,
    id,
    project,
    snapshot,
    implementation,
    started,
    projectionAbi,
    verifyClosure,
    buildVariant: ({ project: child, snapshot, workspace, graph, request, variant }) =>
      buildSourceWindows({
        cache,
        id,
        project: child,
        snapshot,
        started,
        sharedWorkspace: workspace,
        sharedGraph: graph,
        requestOverride: request,
        variantRun: variant,
        omitReceipt: true,
        tolerateFailures,
      }),
  });
}
