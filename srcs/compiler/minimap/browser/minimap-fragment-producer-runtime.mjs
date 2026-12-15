import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { projectConfig } from "../../../scripts/project-config.mjs";
import { resolvePublicConfig } from "../../../scripts/config/public-config.mjs";

const entries = Object.freeze(
  Object.fromEntries(
    ["proof", "layout", "description"].map((name) => [
      name,
      fileURLToPath(
        new URL(`../../../src/client/minimap/capture/minimap-native-${name}.ts`, import.meta.url),
      ),
    ]),
  ),
);
export const minimapFragmentProducerInputRoots = () => Object.values(entries);
/** These exact output programs run in Chrome. Their byte identities contain
 * every bundled dependency, independently of host discovery and batching. */
export function buildMinimapFragmentProducerPrograms() {
  return Promise.all(
    Object.entries(entries).map(async ([name, entry]) => {
      const result = await build({
        entryPoints: [entry],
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
      });
      return [name, result.outputFiles[0].text];
    }),
  ).then((rows) => Object.freeze(Object.fromEntries(rows)));
}
