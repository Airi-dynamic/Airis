/** Restore an exact declared npm distribution without executing install
 * scripts. The resulting package is frozen by the normal runtime inventory. */
import path from "node:path";
import { homedir } from "node:os";
import { readFile, mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { keyOf } from "../../storage/content-identity.mjs";
import { acquireCommandInputLock } from "../../command/inputs/command-acquisition-lock.mjs";
import { runCommand } from "../../../platform/process.mjs";
import { prepareNodeInstallation } from "./index-node-installation.mjs";
import { downloadEnvironment } from "../../../platform/download-environment.mjs";

export async function prepareNpmInstallation(root, { name, version, source, command }, { signal } = {}) {
  const node = await prepareNodeInstallation(root, { signal });
  const parent = path.join(homedir(), ".local/share/docs-symbol-tools/runtime-cache/npm");
  const directory = path.join(parent, keyOf(name, version, source));
  const packageRoot = path.join(directory, "node_modules", name);
  const available = async () => {
    try {
      const pkg = JSON.parse(await readFile(path.join(packageRoot, "package.json")));
      const lock = JSON.parse(await readFile(path.join(directory, "package-lock.json")));
      return (
        pkg.name === name &&
        pkg.version === version &&
        lock.packages?.["node_modules/" + name]?.integrity === source.integrity &&
        (await stat(path.join(packageRoot, command))).isFile()
      );
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes(error.code) || error instanceof SyntaxError) return false;
      throw error;
    }
  };
  await mkdir(parent, { recursive: true });
  const release = await acquireCommandInputLock(directory + ".install.lock", { signal });
  let staging;
  try {
    if (!(await available())) {
      staging = await mkdtemp(directory + ".install-");
      await runCommand(
        node.command,
        [
          node.npm,
          "install",
          "--prefix",
          staging,
          "--ignore-scripts",
          "--omit=dev",
          "--no-audit",
          "--no-fund",
          source.url,
        ],
        await downloadEnvironment(),
        { cwd: root, signal, forwardSignals: true },
      );
      const lock = JSON.parse(await readFile(path.join(staging, "package-lock.json")));
      if (lock.packages?.["node_modules/" + name]?.integrity !== source.integrity)
        throw Error("downloaded npm package differs from its declared integrity: " + name);
      await rm(directory, { recursive: true, force: true });
      await rename(staging, directory);
      staging = null;
    }
    return { directory, packageRoot, command: path.join(packageRoot, command), node };
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true });
    await release();
  }
}
