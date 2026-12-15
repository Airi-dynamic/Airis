import { build } from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { keyOf, digest } from "../../storage/content-identity.mjs";
import { CompilerSession } from "../../storage/store.mjs";
import { importClosure } from "../../storage/dependencies/module-closure.mjs";
import { projectConfig } from "../../../scripts/project-config.mjs";
import { resolvePublicConfig } from "../../../scripts/config/public-config.mjs";

import { verifyMonacoUpstream } from "../../renderer/code/monaco-upstream.mjs";
import { navigationRuntimeEntrypoints } from "../../navigation/navigation-runtime-inputs.mjs";
import { encodeInlinePayload } from "../../../render/content/inline-payload.mjs";

const site = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const validRuntime = (value) => typeof value?.hash === "string" && /^[a-f0-9]{64}$/u.test(value.hash);
export async function navigationMonacoAssets(cache) {
  await verifyMonacoUpstream(site);
  const [entry, bootstrapEntry] = navigationRuntimeEntrypoints(site).monaco;
  const lock = await readFile(path.join(site, "package-lock.json"), "utf8"),
    license = await readFile(path.join(site, "node_modules/monaco-editor/LICENSE"), "utf8"),
    closure = await importClosure([entry, bootstrapEntry]),
    key = keyOf(
      [...closure].map(([name, bytes]) => [path.relative(site, name), bytes ? digest(bytes) : null]),
      lock,
      license,
    );
  const session = new CompilerSession(cache);
  const result = await session.node(
    "navigation-monaco-assets",
    2,
    {},
    [key],
    async () => {
      const common = {
        bundle: true,
        format: "iife",
        minify: true,
        target: "es2022",
        write: false,
        absWorkingDir: site,
        outdir: path.join(site, ".cache/monaco-esbuild"),
        loader: { ".ttf": "dataurl" },
      };
      const worker = await build({
        ...common,
        entryPoints: ["node_modules/monaco-editor/esm/vs/editor/editor.worker.js"],
      });
      const editor = await build({
        ...common,
        entryPoints: [entry],
        define: { __AIRI_MONACO_WORKER_SOURCE__: JSON.stringify(worker.outputFiles[0].text) },
      });
      const script = editor.outputFiles.find((file) => file.path.endsWith(".js"));
      const css = editor.outputFiles.find((file) => file.path.endsWith(".css"));
      if (!script || !css) throw Error("Monaco editor bundle is incomplete");
      const stylesText = `/*\n${license}\n*/\n${css.text}`;
      const stylesHash = await session.store.put(Buffer.from(stylesText));
      const bootstrap = await build({
        ...common,
        entryPoints: [bootstrapEntry],
        define: { __AIRI_MONACO_STYLES__: JSON.stringify({ hash: stylesHash, text: stylesText }) },
      });
      // Keep one classic script for HTTP, file and embedded readers. The
      // publication gateway may serve the entire editor without compression.
      const payload = encodeInlinePayload(bootstrap.outputFiles[0].text + "\n" + script.text);
      const hash = await session.store.put(
        Buffer.from(`/*\n${license}\n*/\ndocument.currentScript.airiMonacoPayload=${payload};\n`),
      );
      const manifestHash = await session.store.put(
        Buffer.from(
          JSON.stringify({
            format: "airi-monaco-assets/1",
            scriptHash: hash,
            stylesHash,
          }),
        ),
      );
      return { hash, stylesHash, manifestHash };
    },
    {
      verify: (value) =>
        validRuntime(value) &&
        [value.stylesHash, value.manifestHash].every(
          (hash) => typeof hash === "string" && /^[a-f0-9]{64}$/u.test(hash),
        ),
      restore: async (value) =>
        (
          await Promise.all(
            [value.hash, value.stylesHash, value.manifestHash].map((hash) => session.store.get(hash)),
          )
        ).every(Boolean),
    },
  );
  const styles = await session.store.get(result.value.stylesHash);
  if (!styles) throw Error("missing/corrupt Monaco stylesheet");
  return {
    hash: result.value.hash,
    manifestHash: result.value.manifestHash,
    styles: { hash: result.value.stylesHash, text: styles.toString("utf8") },
  };
}

export async function navigationRuntime(cache, { monacoRuntime, monacoAssets } = {}) {
  const [main, worker] = navigationRuntimeEntrypoints(site).reader;
  const closure = await importClosure([main, worker]);
  const config = resolvePublicConfig(projectConfig);
  const assets = await (monacoAssets ?? navigationMonacoAssets(cache));
  const monaco = await (monacoRuntime ?? assets.hash);
  const key = keyOf(
    [...closure].map(([name, bytes]) => [path.relative(site, name), bytes ? digest(bytes) : null]),
    await readFile(path.join(site, "package-lock.json"), "utf8"),
    config,
    monaco,
  );
  const session = new CompilerSession(cache);
  const result = await session.node(
    "navigation-runtime",
    1,
    {},
    [key],
    async () => {
      const options = {
        bundle: true,
        format: "iife",
        minify: true,
        target: "es2022",
        write: false,
        charset: "utf8",
      };
      const workerBundle = await build({ ...options, entryPoints: [worker] });
      const mainBundle = await build({
        ...options,
        entryPoints: [main],
        define: {
          __AIRI_SYMBOL_WORKER__: encodeInlinePayload(workerBundle.outputFiles[0].text),
          __AIRI_PUBLIC_CONFIG__: JSON.stringify(config),
          __AIRI_MONACO_HASH__: JSON.stringify(monaco),
        },
      });
      return { hash: await session.store.put(mainBundle.outputFiles[0].contents) };
    },
    { verify: validRuntime, restore: async (value) => Boolean(await session.store.get(value.hash)) },
  );
  return result.value.hash;
}
export { navigationScript } from "../../navigation/navigation-markup.mjs";
