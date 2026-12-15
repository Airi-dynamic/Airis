/** Restore an integrity-locked TypeScript package from its declared source.
 * This runs only in the writable host preparation, before input capture. */
import path from "node:path";
import { homedir } from "node:os";
import { readFile, realpath, mkdir, mkdtemp, rename, rm, cp } from "node:fs/promises";
import { runCommand } from "../../../platform/process.mjs";
import { acquireCommandInputLock } from "../../command/inputs/command-acquisition-lock.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { prepareNodeInstallation } from "./index-node-installation.mjs";
import { toolchainInventory } from "../../symbols/symbols-toolchain.mjs";

export async function prepareTypescriptInstallation(root, manifest, version, signal) {
  const { directory: nodeRoot, command } = await prepareNodeInstallation(root, { signal });
  const expected = manifest.roots.find((entry) =>
    entry.files.some((file) => file.path === "lib/typescript.js"),
  );
  if (!expected) throw Error("TypeScript tool declaration has no compiler package inventory");
  const matches = async (directory) => {
    try {
      const base = await realpath(directory);
      const pkg = JSON.parse(await readFile(path.join(base, "package.json")));
      if (pkg.name !== "typescript" || pkg.version !== version) return null;
      return (await toolchainInventory(base, [base])).digest === expected.digest ? base : null;
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes(error.code) || error instanceof SyntaxError) return null;
      throw error;
    }
  };
  const bundled = await matches(path.join(root, "srcs/node_modules/typescript"));
  const source =
    manifest.sources.find((entry) => /^https?:\/\//u.test(entry.url ?? "")) ?? manifest.sources[0];
  const directory = path.join(
    homedir(),
    ".local/share/docs-symbol-tools/runtime-cache/typescript",
    keyOf(source, expected.digest),
  );
  await mkdir(path.dirname(directory), { recursive: true });
  const release = await acquireCommandInputLock(directory + ".install.lock", { signal });
  let staging, compiler;
  try {
    compiler = await matches(path.join(directory, "node_modules/typescript"));
    if (!compiler) {
      staging = await mkdtemp(directory + ".install-");
      const target = path.join(staging, "node_modules/typescript");
      if (bundled) {
        await mkdir(path.dirname(target), { recursive: true });
        await cp(bundled, target, { recursive: true, verbatimSymlinks: true });
      } else {
        if (!/^https?:\/\//u.test(source?.url ?? ""))
          throw Error("TypeScript configuration needs a retrievable compiler source URL");
        const url = new URL(source.url);
        const requested =
          url.origin === "https://registry.npmjs.org" &&
          url.pathname === `/typescript/-/typescript-${version}.tgz`
            ? [`typescript@${version}`, "--registry=https://registry.npmjs.org"]
            : [source.url];
        await runCommand(
          command,
          [
            path.join(nodeRoot, "lib/node_modules/npm/bin/npm-cli.js"),
            "install",
            "--prefix",
            staging,
            "--ignore-scripts",
            "--omit=dev",
            "--no-audit",
            "--no-fund",
            ...requested,
          ],
          process.env,
          { cwd: root, signal, forwardSignals: true },
        );
        const lock = JSON.parse(await readFile(path.join(staging, "package-lock.json")));
        if (source.integrity && lock.packages?.["node_modules/typescript"]?.integrity !== source.integrity)
          throw Error("downloaded TypeScript package differs from configured source integrity");
      }
      if (!(await matches(target)))
        throw Error("prepared TypeScript package differs from the declared compiler inventory");
      await rm(directory, { recursive: true, force: true });
      await rename(staging, directory);
      staging = null;
      compiler = await realpath(path.join(directory, "node_modules/typescript"));
    }
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true });
    await release();
  }
  return {
    command,
    roots: [compiler, await realpath(nodeRoot)],
  };
}
