import path from "node:path";
import { readFile, stat } from "node:fs/promises";
import { runNativeSourceBuild } from "../../../toolchains/clangd17-local/native-build-runner.mjs";
import { prepareGoSdkInstallation } from "./index-go-sdk-installation.mjs";
import { digest } from "../../storage/content-identity.mjs";
import {
  SNAPSHOT_GO_SOURCE_RECIPE_SHA256,
  SNAPSHOT_GO_DIRECTORY,
  reviewedGoSourceBuild,
  SNAPSHOT_GO_VERSION,
} from "../../symbols/go/go-source-build-identity.mjs";

export async function prepareUpstreamGoInstallation(root, server, { signal } = {}) {
  if (!["v0.17.1", SNAPSHOT_GO_VERSION].includes(server.version)) return null;
  const directory = path.join(root, SNAPSHOT_GO_DIRECTORY);
  const read = async () => {
    try {
      const manifest = JSON.parse(await readFile(path.join(directory, "toolchain.json")));
      if (
        manifest.version !== SNAPSHOT_GO_VERSION ||
        !reviewedGoSourceBuild({
          version: manifest.version,
          sha256: manifest.binarySha256,
          sourceBuild: manifest.sourceBuild,
        })
      )
        return null;
      if (digest(await readFile(manifest.command)) !== manifest.binarySha256) return null;
      for (const entry of manifest.roots) if (!(await stat(entry.root)).isDirectory()) return null;
      return manifest;
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes(error.code) || error instanceof SyntaxError) return null;
      throw error;
    }
  };
  let manifest = await read();
  if (!manifest) {
    if (
      digest(await readFile(path.join(root, "srcs/toolchains/gopls-upstream/recipe.json"))) !==
      SNAPSHOT_GO_SOURCE_RECIPE_SHA256
    )
      throw Error("upstream Go source recipe changed");
    const sdk = await prepareGoSdkInstallation(root, { signal });
    signal?.throwIfAborted();
    await runNativeSourceBuild({
      workspace: root,
      directory,
      script: path.join(root, "srcs/toolchains/gopls-upstream/build-source.mjs"),
      reportFile: path.join(directory, "build-report.json"),
      purpose: "upstream-gopls-source-build",
      requestedBytes: Math.floor(1.5 * 2 ** 30),
      minimumBytes: Math.floor(1.5 * 2 ** 30),
      maxJobs: 1,
      bytesPerJob: 512 * 2 ** 20,
      environment: { ...process.env, AIRI_DOCS_GO_ROOT: sdk.directory },
      signal,
    });
    signal?.throwIfAborted();
    manifest = await read();
    if (!manifest) throw Error("upstream Go producer returned no completed runtime");
  }
  return manifest;
}
