import { build } from "esbuild";
import { fileURLToPath } from "node:url";
export const readingPageEntry = fileURLToPath(
  new URL("../../src/client/reading/windows/reading-static-capture.mjs", import.meta.url),
);
let bootstrap;
/** Runtime assembly has no browser process or screenshot dependencies. */
export function readingPageBootstrap() {
  return (bootstrap ??= build({
    entryPoints: [readingPageEntry],
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    write: false,
    minify: true,
  }).then((result) => result.outputFiles[0].text));
}
