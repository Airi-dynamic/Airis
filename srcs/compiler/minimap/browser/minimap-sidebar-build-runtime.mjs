import { projectConfig } from "../../../scripts/project-config.mjs";
import { resolvePublicConfig } from "../../../scripts/config/public-config.mjs";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
export const minimapSidebarSource = `import {createBuildSidebars,createBuildSidebarsFromInputs} from './src/client/minimap/capture/minimap-build-sidebar';window.createBuildSidebars=createBuildSidebars;window.createBuildSidebarsFromInputs=createBuildSidebarsFromInputs;`;
export function buildMinimapSidebarRuntime() {
  return build({
    stdin: {
      contents: minimapSidebarSource,
      resolveDir: fileURLToPath(new URL("../../../", import.meta.url)),
      loader: "ts",
    },
    define: { __AIRI_PUBLIC_CONFIG__: JSON.stringify(resolvePublicConfig(projectConfig)) },
    bundle: true,
    write: false,
    minify: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
  }).then((result) => result.outputFiles[0].text);
}

const producerEntries = Object.freeze(
  Object.fromEntries(
    ["proof", "layout"].map((name) => [
      "sidebar" + name[0].toUpperCase() + name.slice(1),
      fileURLToPath(
        new URL(`../../../src/client/minimap/capture/minimap-sidebar-native-${name}.ts`, import.meta.url),
      ),
    ]),
  ),
);
export const minimapSidebarProducerInputRoots = () => Object.values(producerEntries);
/** Pixel producers have their own executable closures. Row discovery, cache
 * lookup, checkpoint publication and batching cannot invalidate native rows. */
export function buildMinimapSidebarProducerPrograms() {
  return Promise.all(
    Object.entries(producerEntries).map(async ([name, entry]) => {
      const result = await build({
        entryPoints: [entry],
        define: { __AIRI_PUBLIC_CONFIG__: JSON.stringify(resolvePublicConfig(projectConfig)) },
        bundle: true,
        write: false,
        minify: true,
        format: "iife",
        platform: "browser",
        target: "es2022",
      });
      return [name, result.outputFiles[0].text];
    }),
  ).then((rows) => Object.freeze(Object.fromEntries(rows)));
}
