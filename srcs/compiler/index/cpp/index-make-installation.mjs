/** Recover the GNU Make 4.1 executable used by the Make index provider. */
import path from "node:path";
import { readFile, realpath } from "node:fs/promises";
import { runCommand } from "../../../platform/process.mjs";
import { acquireCommandInputLock } from "../../command/inputs/command-acquisition-lock.mjs";
import { digest } from "../../storage/content-identity.mjs";
import { primaryRepository } from "../../space/space-config.mjs";

const buildDirectory = ".cache/toolchains/make41-local";
const recipeDirectory = "srcs/toolchains/clangd17-local";

async function optionalRead(file) {
  try {
    return await readFile(file);
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return null;
    throw error;
  }
}

async function readProducedMake(root, recipeDigest) {
  const directory = path.join(root, buildDirectory);
  const command = path.join(directory, "build/make");
  const bytes = await optionalRead(path.join(directory, "build-report.json"));
  if (!bytes) return null;
  let report;
  try {
    report = JSON.parse(bytes);
  } catch {
    return null;
  }
  if (
    report?.status !== "gnu-make-source-rebuilt" ||
    report.execution?.sha256 !== recipeDigest ||
    report.toolVersion !== "GNU Make 4.1" ||
    report.command !== command
  )
    return null;
  const binary = await optionalRead(command);
  if (binary && digest(binary) === report.sha256) return { command, sha256: report.sha256 };
  return null;
}

export async function prepareMakeInstallation(root, grammar, installation, { signal } = {}) {
  if (installation) {
    const command = await realpath(installation.command);
    return { command, sha256: digest(await readFile(command)) };
  }
  const declared = grammar.makeCommand ?? "/usr/bin/make";
  const binary = await optionalRead(declared);
  if (binary && digest(binary) === grammar.makeBinarySha256) return null;

  const recipe = path.join(root, recipeDirectory, "build-make.py");
  const recipeDigest = digest(await readFile(recipe));
  const primary = primaryRepository(root);
  const shared = primary === root ? null : await readProducedMake(primary, recipeDigest);
  if (shared) return shared;

  const release = await acquireCommandInputLock(path.join(root, buildDirectory + ".install.lock"), {
    signal,
  });
  try {
    const local = await readProducedMake(root, recipeDigest);
    if (local) return local;
    await runCommand(process.execPath, [path.join(root, recipeDirectory, "build-make.mjs")], process.env, {
      cwd: root,
      signal,
      forwardSignals: true,
    });
    const restored = await readProducedMake(root, recipeDigest);
    if (!restored) throw Error("GNU Make source producer returned no completed runtime");
    return restored;
  } finally {
    await release();
  }
}
