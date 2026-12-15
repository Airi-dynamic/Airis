/** Recreate the native-12 service from its portable source recipe when a
 * host has no usable installation. No old executable is copied into place. */
import path from "node:path";
import { homedir } from "node:os";
import { readFile, realpath, stat } from "node:fs/promises";
import { digest } from "../../storage/content-identity.mjs";
import { runCommand } from "../../../platform/process.mjs";
import {
  NATIVE12_SOURCE_RECIPE_SHA256,
  reviewedNative12SourceBuild,
} from "../../symbols/go/go-source-build-identity.mjs";
import { prepareGoSdkInstallation } from "./index-go-sdk-installation.mjs";

async function optional(read) {
  try {
    return await read();
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return null;
    throw error;
  }
}

async function goSdk(root, declared, signal) {
  const candidates = [
    declared,
    path.join(root, ".cache/toolchains/go1234-local/go"),
    path.join(homedir(), ".local/share/docs-symbol-tools/go1.23.4"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    const version = await optional(() => readFile(path.join(candidate, "VERSION"), "utf8"));
    if (
      version?.split("\n")[0] === "go1.23.4" &&
      (await optional(() => stat(path.join(candidate, "bin/go"))))
    )
      return realpath(candidate);
  }
  return (await prepareGoSdkInstallation(root, { signal })).directory;
}

export async function prepareNativeGoInstallation(root, server, environment, { signal } = {}) {
  if (server.version !== "v0.17.1+docs.error-method.12") return null;
  const recipe = await readFile(path.join(root, "srcs/toolchains/gopls-native12/recipe.json"));
  if (digest(recipe) !== NATIVE12_SOURCE_RECIPE_SHA256) throw Error("native Go source recipe changed");
  const directory = path.join(root, ".cache/toolchains/gopls-native12");
  const manifestFile = path.join(directory, "toolchain.json");
  const readManifest = async () => {
    const bytes = await optional(() => readFile(manifestFile));
    if (!bytes) return null;
    let manifest;
    try {
      manifest = JSON.parse(bytes);
    } catch {
      return null;
    }
    if (
      !reviewedNative12SourceBuild({
        version: manifest.version,
        sha256: manifest.binarySha256,
        sourceBuild: manifest.sourceBuild,
      })
    )
      return null;
    for (const entry of manifest.roots)
      if (!(await optional(() => stat(entry.root)))?.isDirectory()) return null;
    const binary = await optional(() => readFile(manifest.command));
    const helper = await optional(() => readFile(manifest.nativeAssemblerPatch.helper.command));
    if (
      !binary ||
      digest(binary) !== manifest.binarySha256 ||
      !helper ||
      digest(helper) !== manifest.nativeAssemblerPatch.helper.sha256
    )
      return null;
    return manifest;
  };
  let manifest = await readManifest();
  if (!manifest) {
    const sdk = await goSdk(root, environment?.GOROOT, signal);
    await runCommand(
      process.execPath,
      [path.join(root, "srcs/toolchains/gopls-native12/build.mjs")],
      { ...process.env, AIRI_DOCS_GO_ROOT: sdk },
      { cwd: root, signal, forwardSignals: true },
    );
    manifest = await readManifest();
    if (!manifest) throw Error("native Go producer returned no completed runtime");
  }
  return manifest;
}
