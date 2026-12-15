import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { readingPageBootstrap } from "../../reader/reading-page-bootstrap.mjs";
import {
  externalizeReaderPreviewFonts,
  withoutReaderFontFaces,
} from "../../../scripts/page/reader-fonts.mjs";
import { wrapPayload } from "../../../scripts/page/payload-script.mjs";
import { prepareLayoutInputs } from "../source/minimap-layout-inputs.mjs";
import { digest } from "../../storage/content-identity.mjs";
const require = createRequire(import.meta.url);
const compositor = fileURLToPath(
  new URL("../../../src/client/minimap/tiles/minimap-compositor.worker.ts", import.meta.url),
);

const runtimes = new Map();
function runtimeInputs(prebuiltOnly) {
  if (!runtimes.has(prebuiltOnly))
    runtimes.set(
      prebuiltOnly,
      Promise.all([
        prebuiltOnly ? null : readingPageBootstrap(),
        build({
          entryPoints: [compositor],
          bundle: true,
          platform: "browser",
          format: "iife",
          target: "es2022",
          write: false,
          minify: true,
        }).then((result) => result.outputFiles[0].text),
        readFile(require.resolve("lz4-wasm/lz4_wasm_bg.wasm")),
        readFile(require.resolve("lz4-wasm/LICENSE_MIT"), "utf8"),
      ]),
    );
  return runtimes.get(prebuiltOnly);
}
/** Compile the existing browser preparation backend, never document pixels.
 * Page hosts may publish the content reference; inline consumers request bytes. */
export async function prepareMinimapRuntime({
  session,
  emit,
  css = "",
  prebuiltOnly = false,
  inheritReaderFonts = false,
  html,
  onWork,
  signal,
}) {
  signal?.throwIfAborted();
  css = inheritReaderFonts ? withoutReaderFontFaces(css) : externalizeReaderPreviewFonts(css);
  const [page, worker, wasm, license] = await runtimeInputs(prebuiltOnly);
  let payload,
    built = false;
  const result = await session.node(
    "minimap-runtime",
    1,
    { css, inheritReaderFonts, prebuiltOnly },
    [page === null ? null : digest(page), digest(worker), digest(wasm), digest(license)],
    async () => {
      built = true;
      payload = wrapPayload(
        gzipSync(
          Buffer.from(
            JSON.stringify({
              ...(!prebuiltOnly ? { page, css } : {}),
              ...(inheritReaderFonts ? { inheritReaderFonts: true } : {}),
              worker,
              wasm: wasm.toString("base64"),
              licenses: [{ name: "lz4-wasm 0.9.2", license: "MIT", text: license }],
            }),
          ),
          { level: 6, mtime: 0 },
        ),
      );
      return { digest: await session.store.put(payload) };
    },
    {
      signal,
      verify: async (value) =>
        typeof value?.digest === "string" && Boolean((payload = await session.store.get(value.digest))),
    },
  );
  if (emit) await emit(payload ?? (await session.store.get(result.value.digest)), result.value.digest);
  const layoutInputs = html ? await prepareLayoutInputs(html, session, emit) : undefined;
  signal?.throwIfAborted();
  onWork?.({
    minimapRuntimeBuilt: Number(built),
    minimapRuntimeReused: Number(!built),
    minimapRuntimePackedBytes: payload?.length ?? 0,
  });
  return {
    file: "reading-map/" + result.value.digest + ".bin",
    digest: result.value.digest,
    ...(layoutInputs ? { layoutInputs } : {}),
  };
}
