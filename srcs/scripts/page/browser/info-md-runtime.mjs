import { buildInfoMdHtml } from "../../../src/info-md/build-web.mjs";
import { fileURLToPath } from "node:url";
const id = "virtual:info-md-runtime";
const source = async () =>
  `export const editorBase64 = ${JSON.stringify(Buffer.from(await buildInfoMdHtml()).toString("base64"))};`;

export function infoMdVitePlugin() {
  return {
    name: "info-md-runtime",
    apply: "serve",
    enforce: "pre",
    resolveId(value) {
      return value === id ? "\0" + id : null;
    },
    load(value) {
      return value === "\0" + id ? source() : null;
    },
    configureServer(server) {
      server.watcher.add(fileURLToPath(new URL("../../../src/info-md/", import.meta.url)));
    },
    handleHotUpdate(context) {
      const sharedTerminalStyle = context.file.endsWith("/src/styles/terminal/terminal-themes.css");
      if (
        !context.file.includes("/src/info-md/") &&
        !sharedTerminalStyle &&
        !context.file.includes("/src/shared/")
      )
        return;
      const module = context.server.moduleGraph.getModuleById("\0" + id);
      if (module) context.server.moduleGraph.invalidateModule(module);
      context.server.ws.send({ type: "full-reload" });
      return [];
    },
  };
}
