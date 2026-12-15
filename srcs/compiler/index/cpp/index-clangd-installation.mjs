/** Restore host executables from the checked-in LLVM recipes. SDK/header
 * inputs remain the separate inventories declared by each project. */
import path from "node:path";
import { readFile, stat } from "node:fs/promises";
import { runCommand } from "../../../platform/process.mjs";
import { acquireCommandInputLock } from "../../command/inputs/command-acquisition-lock.mjs";
import { clangdResourceInventory } from "../../symbols/clangd/clangd-native-toolchain.mjs";
import { digest, keyOf } from "../../storage/content-identity.mjs";
import {
  CLANGD17_FROZEN_VARIANT,
  CLANGD17_SOURCE_RECIPE_SHA256,
} from "../../symbols/clangd/clangd17-reader-contract.mjs";
import { CLANGD_FILE_SESSION_POLICY } from "../../symbols/clangd/symbols-clangd-file-session.mjs";
import { frameworkPath } from "../../../scripts/project-location.mjs";

async function optional(operation) {
  try {
    return await operation();
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return null;
    throw error;
  }
}
const present = (file) => file && optional(() => stat(file));
const buildDirectory = (root) => path.join(root, ".cache/toolchains/clangd17-frozen-2");

// A registered site can use a producer from its primary repository while
// retaining its own SDK. Skip incomplete reports during a concurrent build.
async function localProducer(root, primary) {
  for (const base of new Set([root, primary])) {
    const bytes = await optional(() => readFile(path.join(buildDirectory(base), "build-report.json")));
    if (!bytes) continue;
    let report;
    try {
      report = JSON.parse(bytes);
    } catch {
      continue;
    }
    if (
      report?.status !== "built-native-controls-passed-not-accepted" ||
      report.sourceRecipeSha256 !== CLANGD17_SOURCE_RECIPE_SHA256 ||
      report.producerSha256 !==
        digest(await readFile(path.join(root, "srcs/toolchains/clangd17-local/build.mjs"))) ||
      !(await present(report.artifacts?.find((row) => path.basename(row.file) === "clangd")?.file)) ||
      !(await present(report.compilerResources?.directory))
    )
      continue;
    const patches = await Promise.all(
      report.patches.map(async (row) => {
        const file = row.file.startsWith("site/toolchains/")
          ? path.join(frameworkPath(root), row.file.slice("site/".length))
          : path.join(root, row.file);
        const bytes = await optional(() => readFile(file));
        return bytes !== null && digest(bytes) === row.sha256;
      }),
    );
    if (patches.every(Boolean)) return report;
  }
}

export async function prepareClangdInstallation(
  root,
  target,
  installation,
  { signal, primary = root, explicit = Boolean(process.env.AIRI_DOCS_INDEX_INSTALLATION) } = {},
) {
  const installed = { ...installation };
  const native = installed.nativeToolchain ?? target.nativeToolchain;
  const command = installed.command ?? target.command;
  const resources = installed.resourceDirectory ?? target.nativeToolchain?.resourceDirectory;
  const lexical = installed.lexicalDirectory ?? target.lexical?.directory;
  const needsClangd =
    !(await present(command)) || !(await present(resources && path.join(resources, "include/stddef.h")));
  const needsLexical = !(await present(lexical && path.join(lexical, "clang/native/libclang.so")));
  const canReuse =
    !explicit &&
    target.toolVersion === "17.0.3" &&
    target.querySessionPolicy === CLANGD_FILE_SESSION_POLICY &&
    target.queryBarrierPolicy === "synchronous-native-index/1";
  if (!needsClangd && !needsLexical && !canReuse) return installed;
  if (
    native?.sourceCommit !== "888437e1b60011b8a375dd30928ec925b448da57" &&
    !(native === undefined && target.toolVersion === "17.0.3")
  )
    throw Error("no original-source clangd producer declared for " + native?.sourceCommit);
  const release = await acquireCommandInputLock(path.join(root, ".cache/toolchains/llvm.install.lock"), {
    signal,
  });
  const run = (file, args = []) =>
    runCommand(
      process.execPath,
      [path.join(root, "srcs/toolchains/clangd17-local", file), ...args],
      process.env,
      { cwd: root, signal, forwardSignals: true },
    );
  try {
    let report = (needsClangd || canReuse) && (await localProducer(root, canReuse ? primary : root));
    if (needsClangd || report) {
      const script = path.join(root, "srcs/toolchains/clangd17-local/recipe.json");
      if (digest(await readFile(script)) !== CLANGD17_SOURCE_RECIPE_SHA256)
        throw Error("clangd source recipe changed");
      if (!report) {
        const base = buildDirectory(root);
        await run(
          "build.mjs",
          (await present(path.join(base, "source/.native-source.json"))) ? ["--resume"] : [],
        );
        report = await localProducer(root, root);
        if (!report) throw Error("clangd build did not produce a complete report");
      }
      const executable = report.artifacts.find((row) => path.basename(row.file) === "clangd");
      if (digest(await readFile(executable.file)) !== executable.sha256)
        throw Error("source-built clangd differs from its completed producer report");
      const inventory = await clangdResourceInventory(
        needsClangd ? report.compilerResources.directory : resources,
      );
      installed.command = executable.file;
      installed.resourceDirectory = inventory.root;
      installed.nativeToolchain = {
        schema: "clangd-native-toolchain/1",
        sourceCommit: report.upstreamCommit,
        ...native,
        variant: CLANGD17_FROZEN_VARIANT,
        buildIdentity: report.recipe,
        patchSha256: keyOf(report.patches),
        resourceDirectory: inventory.root,
        resourceDigest: inventory.digest,
        sourceBuild: report.sourceBuild,
      };
    }
    if (needsLexical) {
      const base = path.join(root, ".cache/toolchains/libclang1706-local");
      let report = await optional(async () =>
        JSON.parse(await readFile(path.join(base, "build-report.json"))),
      );
      const script = digest(
        await readFile(path.join(root, "srcs/toolchains/clangd17-local/build-lexical.py")),
      );
      if (
        report?.status !== "libclang-rebuilt-native-version-verified" ||
        report.execution?.sha256 !== script ||
        !(await present(report?.directory && path.join(report.directory, "clang/native/libclang.so")))
      ) {
        await run("build-lexical.mjs");
        report = JSON.parse(await readFile(path.join(base, "build-report.json")));
      }
      installed.lexicalDirectory = report.directory;
    }
    return installed;
  } finally {
    await release();
  }
}
