import { projectConfig } from "../../project-config.mjs";
import { resolvePublicConfig } from "../../config/public-config.mjs";
import { encodeInlinePayload } from "../../../render/content/inline-payload.mjs";
const publicDefines = { __AIRI_PUBLIC_CONFIG__: JSON.stringify(resolvePublicConfig(projectConfig)) };
import { browserBundle } from "./browser-bundle.mjs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const siteDir = fileURLToPath(new URL("../../../", import.meta.url));
const workerEntry = path.join(siteDir, "src/client/diagram/diagram-worker.ts");
const runtimeEntry = path.join(siteDir, "src/client/diagram/diagram.ts");
export const diagramRuntimeInputRoots = () => [runtimeEntry, workerEntry];

// Only deduplicate concurrent requests. A process-lifetime promise went stale
// after edits in the Vite server and also mixed minified/unminified requests.
const workerTasks = new Map();

function buildDiagramWorker({ minify = true } = {}) {
  if (workerTasks.has(minify)) return workerTasks.get(minify);
  const task = browserBundle({
    entryPoints: [workerEntry],
    define: publicDefines,
    bundle: true,
    minify,
    format: "iife",
    platform: "browser",
    target: "es2019",
    charset: "utf8",
    banner: {
      js: "/*! Unmodified elkjs 0.12.0 (EPL-2.0). Source https://github.com/kieler/elkjs/tree/v0.12.0 */",
    },
    write: false,
  })
    .then((result) => result.javascript)
    .finally(() => workerTasks.delete(minify));
  workerTasks.set(minify, task);
  return task;
}

export function diagramAssetsPlugin({ minifyWorker = false } = {}) {
  const workerId = "\0diagram-worker-source";
  return {
    name: "diagram-assets",
    // Production HTML receives one minified inline runtime in postbuild. This
    // virtual module is needed only by Vite's development module graph.
    apply: "serve",
    enforce: "pre",
    handleHotUpdate(context) {
      if (!context.file.startsWith(path.join(siteDir, "src") + path.sep)) return;
      const module = context.server.moduleGraph.getModuleById(workerId);
      if (module) context.server.moduleGraph.invalidateModule(module);
      context.server.ws.send({ type: "full-reload" });
    },
    resolveId(id) {
      if (id === "virtual:diagram-worker-source") return workerId;
      return null;
    },
    async load(id) {
      if (id === workerId)
        return `export default ${JSON.stringify(await buildDiagramWorker({ minify: minifyWorker }))};`;
      return null;
    },
  };
}

function diagramEsbuildPlugin({ minifyWorker = true } = {}) {
  return {
    name: "diagram-assets",
    setup(build) {
      build.onResolve({ filter: /^virtual:diagram-worker-source$/ }, (args) => ({
        path: args.path,
        namespace: "diagram-assets",
      }));
      build.onLoad({ filter: /.*/, namespace: "diagram-assets" }, async () => ({
        contents: `export default ${encodeInlinePayload(await buildDiagramWorker({ minify: minifyWorker }))};`,
        loader: "js",
      }));
    },
  };
}

export async function buildDiagramRuntime({ minify = true } = {}) {
  const result = await browserBundle({
    entryPoints: [runtimeEntry],
    bundle: true,
    minify,
    format: "iife",
    platform: "browser",
    target: "es2019",
    charset: "utf8",
    define: { ...publicDefines, "import.meta.env.DEV": "false", "import.meta.url": '""' },
    write: false,
    plugins: [diagramEsbuildPlugin({ minifyWorker: minify })],
  });
  return result.javascript;
}
