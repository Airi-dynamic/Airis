import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { projectConfig } from "../../scripts/project-config.mjs";
import { resolvePublicConfig } from "../../scripts/config/public-config.mjs";
import { ensureCacheNodeModules } from "../storage/cache/cache-layout.mjs";
import { digest } from "../storage/content-identity.mjs";
import { atomicWrite } from "../storage/storage-access.mjs";

/** Only renderer sources and this bundling algorithm key this artifact. Host
 * scheduling and source-inventory changes must not re-run esbuild. */
export async function kitFor(cache, key, site, cacheRoot) {
  const publicConfig = resolvePublicConfig(projectConfig);
  // bundle 里 react-dom/server 一类是外部裸导入，得从缓存目录向上解析到 srcs/node_modules。
  await ensureCacheNodeModules(cacheRoot);
  const identity = `${key}-${digest(JSON.stringify(publicConfig))}`;
  const kit = path.join(cache, `renderer-${identity}.mjs`);
  const bindings = path.join(cache, `page-bindings-${identity}.mjs`);
  await Promise.all([
    bundle(kit, "renderer/render-entry.tsx"),
    bundle(bindings, "document/page/page-bindings-entry.tsx"),
  ]);
  return { kit, pageBindings: (await import(pathToFileURL(bindings))).pageBindings() };

  async function bundle(output, entry) {
    try {
      const [bytes, expected] = await Promise.all([readFile(output), readFile(output + ".sha256", "utf8")]);
      if (digest(bytes) === expected) return;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const result = await build({
      // Frozen commands compile from different snapshot directories. Source
      // labels in the bundle are relative to this captured project, so their
      // temporary pathname cannot change an otherwise identical page recipe.
      absWorkingDir: path.dirname(site),
      entryPoints: [path.join(site, "compiler", entry)],
      bundle: true,
      packages: "external",
      platform: "node",
      format: "esm",
      target: "node22",
      jsx: "automatic",
      define: {
        __AIRI_PUBLIC_CONFIG__: JSON.stringify(publicConfig),
      },
      write: false,
    });
    await atomicWrite(output, result.outputFiles[0].contents);
    await atomicWrite(output + ".sha256", digest(result.outputFiles[0].contents));
  }
}
