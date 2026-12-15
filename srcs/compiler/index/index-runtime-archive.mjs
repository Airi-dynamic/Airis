/** Install one declared upstream archive into an isolated content-addressed
 * runtime directory. The caller supplies the files its producer consumes. */
import path from "node:path";
import { homedir } from "node:os";
import { mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { keyOf } from "../storage/content-identity.mjs";
import { acquireOriginalSource } from "../source/inputs/original-source-acquisition.mjs";
import { acquireCommandInputLock } from "../command/inputs/command-acquisition-lock.mjs";
import { runCommand } from "../../platform/process.mjs";
import { toolchainInventory } from "../symbols/symbols-toolchain.mjs";

export function runtimeArchiveDirectory({ url, sha256, strip = 0, headerDirectories, runtimeScope }) {
  const base = path.join(homedir(), ".local/share/docs-symbol-tools/runtime-cache/archives");
  const key = keyOf(url, sha256, headerDirectories ?? strip);
  return path.join(base, runtimeScope ? keyOf(key, runtimeScope) : key);
}

export async function installRuntimeArchive(
  root,
  specification,
  { signal, expectedDigest, restore = false } = {},
) {
  const { strip = 0, required = [], headerDirectories, format } = specification;
  const directory = runtimeArchiveDirectory(specification);
  const present = async () =>
    (
      await Promise.all(
        required.map((file) =>
          stat(path.join(directory, file)).catch((error) => {
            if (["ENOENT", "ENOTDIR"].includes(error.code)) return null;
            throw error;
          }),
        ),
      )
    ).every(Boolean);
  await mkdir(path.dirname(directory), { recursive: true });
  const release = await acquireCommandInputLock(directory + ".install.lock", { signal });
  const matches = async (location) =>
    !expectedDigest || (await toolchainInventory(location)).digest === expectedDigest;
  let staging;
  try {
    const reusable = async () => (await present()) && (await matches(directory));
    if (
      !restore &&
      (await reusable().catch((error) => {
        if (["ENOENT", "ENOTDIR"].includes(error.code)) return false;
        throw error;
      }))
    )
      return directory;
    const archive = await acquireOriginalSource(root, specification, { signal });
    staging = await mkdtemp(directory + ".install-");
    const command = headerDirectories ? "python3" : format === "zip" ? "unzip" : "tar";
    const args = headerDirectories
      ? [path.join(root, "srcs/ops/unpack_sdk_headers.py"), archive, staging, ...headerDirectories]
      : format === "zip"
        ? ["-q", archive, "-d", staging]
        : ["-xf", archive, "--strip-components=" + strip, "-C", staging];
    await runCommand(command, args, process.env, {
      cwd: root,
      signal,
      forwardSignals: true,
    });
    for (const file of required) await stat(path.join(staging, file));
    if (!(await matches(staging)))
      throw Error("restored runtime archive differs from frozen inventory: " + directory);
    await rm(directory, { recursive: true, force: true });
    await rename(staging, directory);
    staging = null;
    return directory;
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true });
    await release();
  }
}
