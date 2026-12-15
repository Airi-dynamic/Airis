import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { projectConfig } from "../../../scripts/project-config.mjs";
import { resolvePublicConfig } from "../../../scripts/config/public-config.mjs";

export const minimapLogicalBuildSource = `
import {createLogicalMinimapCapture} from './src/client/minimap/capture/minimap-logical-capture';
window.minimapLogicalBuildReady=createLogicalMinimapCapture().then(capture=>{
 window.minimapLogicalBuild=capture;
 return capture.snapshot();
});
`;
export function buildLogicalMinimapRuntime() {
  return build({
    stdin: {
      contents: minimapLogicalBuildSource,
      resolveDir: fileURLToPath(new URL("../../../", import.meta.url)),
      loader: "ts",
    },
    define: {
      __AIRI_MINIMAP_BUILD__: "true",
      __AIRI_PUBLIC_CONFIG__: JSON.stringify(resolvePublicConfig(projectConfig)),
    },
    bundle: true,
    write: false,
    minify: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
  }).then((r) => r.outputFiles[0].text);
}
