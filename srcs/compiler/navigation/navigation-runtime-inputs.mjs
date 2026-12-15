import path from "node:path";

/** Concrete esbuild entry points shared by the producer and early planner. */
export function navigationRuntimeEntrypoints(site) {
  return {
    reader: ["code/code-reader.mjs", "source/symbols/symbols-worker.mjs"].map((name) =>
      path.join(site, "src/client", name),
    ),
    monaco: ["code/monaco/monaco-entry.mjs", "code/monaco/monaco-style-bootstrap.mjs"].map((name) =>
      path.join(site, "src/client", name),
    ),
  };
}

/** These bundles are loaded after page selection, so ordinary app imports
 * cannot witness their inputs. Include their producer and external lock/license
 * before the no-op decision; closures discover all relative descendants. */
export function navigationRuntimeInputRoots(site) {
  const entries = navigationRuntimeEntrypoints(site);
  return [
    ...entries.reader,
    ...entries.monaco,
    path.join(site, "compiler/symbols/acceptance/symbols-delivery.mjs"),
    path.join(site, "package-lock.json"),
    path.join(site, "node_modules/monaco-editor/LICENSE"),
  ];
}
