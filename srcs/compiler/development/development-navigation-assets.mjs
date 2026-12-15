import path from "node:path";
import { navigationRuntimeInputRoots } from "../navigation/navigation-runtime-inputs.mjs";
import { navigationMonacoAssets, navigationRuntime } from "../symbols/acceptance/symbols-delivery.mjs";

/** Browser-only source-reader updates keep the accepted semantic indexes.
 * These are the same runtime producers used by ordinary publication. */
export async function prepareDevelopmentNavigationAssets({ root, baseline, snapshot }) {
  await snapshot.dependencies.closure(navigationRuntimeInputRoots(path.join(root, "srcs")), {
    client: true,
    cached: true,
  });
  const monaco = await navigationMonacoAssets(baseline.artifactRoot),
    runtime = await navigationRuntime(baseline.artifactRoot, { monacoAssets: monaco });
  return {
    runtime,
    monaco: monaco.hash,
    outputs: Object.fromEntries(
      [runtime, monaco.hash].map((hash) => ["symbol-assets/" + hash + ".js", hash]),
    ),
  };
}
