import path from "node:path";
import { mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { acquireOriginalSource } from "../../source/inputs/original-source-acquisition.mjs";
import { acquireCommandInputLock } from "../../command/inputs/command-acquisition-lock.mjs";
import { prepareGcc10Headers } from "./index-cpp-sysroot-installation.mjs";
import { clangdResourceInventory } from "../../symbols/clangd/clangd-native-toolchain.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { runCommand } from "../../../platform/process.mjs";

async function installOpenSsl(root, recipe, signal) {
  const base = path.join(root, ".cache/toolchains/bazel-openssl");
  const prefix = path.join(base, keyOf("bazel-openssl-sdk/1", recipe, process.platform, process.arch));
  await mkdir(base, { recursive: true });
  const release = await acquireCommandInputLock(prefix + ".install.lock", { signal });
  let staging;
  try {
    if (
      await stat(path.join(prefix, "lib/pkgconfig/openssl.pc")).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      })
    )
      return prefix;
    const archive = await acquireOriginalSource(root, { ...recipe, transport: "host-network" }, { signal });
    staging = await mkdtemp(path.join(base, "install-"));
    const source = path.join(staging, "source");
    await mkdir(source);
    const run = (command, args) =>
      runCommand(command, args, process.env, { cwd: source, signal, forwardSignals: true });
    await run("tar", ["-xf", archive, "--strip-components=1", "-C", source]);
    // Generated opensslconf.h and libraries come from the same release.
    // Configure the final prefix so pkg-config remains valid after the move.
    await run("./config", ["no-shared", "no-tests", "--prefix=" + prefix, "--libdir=lib"]);
    await run("make", ["-j" + Math.max(1, availableParallelism() - 1), "build_libs"]);
    await run("make", ["install_dev", "DESTDIR=" + path.join(staging, "root")]);
    await rename(path.join(staging, "root", prefix), prefix);
    return prefix;
  } finally {
    try {
      if (staging) await rm(staging, { recursive: true, force: true });
    } finally {
      await release();
    }
  }
}

export async function prepareBazelSdk(root, target, { signal } = {}) {
  const sdk = target.bazel.hostSdk;
  if (!sdk) return;
  const gcc = await prepareGcc10Headers(root, { signal });
  const openssl = await installOpenSsl(root, sdk.openssl, signal);
  const include = [...gcc, path.join(openssl, "include")];
  const inputs = new Map((target.nativeToolchain?.inputs ?? []).map((item) => [item.directory, item]));
  for (const directory of [...include, path.join(openssl, "lib/pkgconfig")]) {
    const actual = await clangdResourceInventory(directory);
    inputs.set(actual.root, {
      directory: actual.root,
      role: include.includes(directory) ? "headers" : "configuration",
      digest: actual.digest,
    });
  }
  target.nativeToolchain = {
    ...target.nativeToolchain,
    compileArguments: [
      ...(target.nativeToolchain?.compileArguments ?? []),
      "-nostdinc++",
      ...include.flatMap((directory) => ["-isystem", directory]),
    ],
    inputs: [...inputs.values()],
  };
  target.bazel.opensslPrefix = openssl;
}
