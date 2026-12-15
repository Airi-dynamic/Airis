import { build } from "esbuild";
import { fileURLToPath } from "node:url";
const id = "virtual:airi-wargames-worker";
async function source() {
  const r = await build({
    entryPoints: [fileURLToPath(new URL("../../../src/client/wargames/worker.ts", import.meta.url))],
    bundle: true,
    write: false,
    format: "iife",
    target: "es2020",
    minify: true,
  });
  return `export default ${JSON.stringify(r.outputFiles[0].text)};`;
}

export function wargamesVitePlugin() {
  return {
    name: "wargames-worker",
    enforce: "pre",
    resolveId(value) {
      return value === id ? "\0" + id : null;
    },
    load(value) {
      return value === "\0" + id ? source() : null;
    },
    handleHotUpdate(context) {
      if (context.file.includes("/client/wargames/")) {
        const module = context.server.moduleGraph.getModuleById("\0" + id);
        if (module) context.server.moduleGraph.invalidateModule(module);
        context.server.ws.send({ type: "full-reload" });
        return [];
      }
    },
  };
}
