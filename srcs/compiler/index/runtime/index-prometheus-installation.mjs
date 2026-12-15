/** Restore the Prometheus SDK requested by a CMake index. */
import path from "node:path";
import { homedir } from "node:os";
import { mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { runCommand } from "../../../platform/process.mjs";
import { acquireCommandInputLock } from "../../command/inputs/command-acquisition-lock.mjs";
import { acquireOriginalSource } from "../../source/inputs/original-source-acquisition.mjs";
import { prepareCmakeRuntime } from "../cpp/index-cmake-installation.mjs";

const sources = [
  {
    repository: "jupp0r/prometheus-cpp",
    commit: "4d6b61a65c55b70c1d379703bbd23c3c06aaa7ed", // v0.7.0
    sha256: "2f85c7065e92a9a99951f7710b23464867285f64bcb287f96eeb11c7adae87e9",
    directory: "source",
  },
  {
    repository: "civetweb/civetweb",
    commit: "ce8f6d38a60eb16c996afee1e5340f76ef4d0923", // v0.7.0's gitlink
    sha256: "5c389c344bbda63d207032d966475e51afe2d3cab5842cd9e48b7a8742c06ca9",
    directory: "source/3rdparty/civetweb",
  },
];
const prefixFlag = "-DCMAKE_PREFIX_PATH=";
const coreFiles = ["include/prometheus/registry.h", "lib/libprometheus-cpp-core.a"];
const pullFiles = ["include/prometheus/exposer.h", "lib/libprometheus-cpp-pull.a"];

async function hasSdk(prefix, pull) {
  if (!path.isAbsolute(prefix)) return false;
  return (
    await Promise.all(
      [...coreFiles, ...(pull ? pullFiles : [])].map((file) =>
        stat(path.join(prefix, file)).catch((error) => {
          if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
          throw error;
        }),
      ),
    )
  ).every((file) => file?.isFile());
}

export async function preparePrometheusInstallation(root, clangd, { signal } = {}) {
  if (clangd?.buildSystem !== "cmake") return;
  const args = clangd.cmakeArgs ?? [];
  if (!clangd.prometheus) return;
  if (!["core", "pull"].includes(clangd.prometheus))
    throw Error("clangd.prometheus must select core or pull");
  const pull = clangd.prometheus === "pull";
  const flag = args.findLast((arg) => arg.startsWith(prefixFlag));
  const prefixes = flag ? flag.slice(prefixFlag.length).split(";").filter(Boolean) : [];
  const environmentPrefixes = (clangd.cmakeEnvironment?.CMAKE_PREFIX_PATH ?? "")
    .split(path.delimiter)
    .filter(Boolean);
  for (const prefix of new Set([...prefixes, ...environmentPrefixes])) if (await hasSdk(prefix, pull)) return;
  const sdk = await install(root, pull, signal);
  clangd.cmakeArgs = [
    ...args.filter((arg) => !arg.startsWith(prefixFlag)),
    prefixFlag + [sdk, ...prefixes].join(";"),
  ];
}

async function install(root, pull, signal) {
  const cache = path.join(homedir(), ".local/share/docs-symbol-tools/runtime-cache");
  const pullSdk = path.join(cache, "prometheus-cpp-v0.7.0-pull");
  const sdk = pull ? pullSdk : path.join(cache, "prometheus-cpp-v0.7.0-core");
  if (await hasSdk(pullSdk, pull)) return pullSdk;
  await mkdir(cache, { recursive: true });
  const release = await acquireCommandInputLock(sdk + ".install.lock", { signal });
  let staging;
  try {
    if (await hasSdk(sdk, pull)) return sdk;
    staging = await mkdtemp(sdk + ".install-");
    const run = (command, args) =>
      runCommand(command, args, process.env, { cwd: staging, signal, forwardSignals: true });
    for (const { repository, commit, sha256, directory } of pull ? sources : sources.slice(0, 1)) {
      const url = `https://codeload.github.com/${repository}/tar.gz/${commit}`;
      const name = `${path.basename(repository)}-${commit}.tar.gz`;
      const archive = await acquireOriginalSource(root, { name, url, sha256 }, { signal });
      await mkdir(path.join(staging, directory), { recursive: true });
      await run("tar", ["-xzf", archive, "--strip-components=1", "-C", directory]);
    }
    const { command: cmake } = await prepareCmakeRuntime(root, { signal });
    const output = path.join(staging, "install");
    await run(cmake, [
      "-S",
      "source",
      "-B",
      "build",
      `-DENABLE_PULL=${pull ? "ON" : "OFF"}`,
      "-DENABLE_PUSH=OFF",
      "-DENABLE_TESTING=OFF",
      "-DBUILD_SHARED_LIBS=OFF",
      "-DCMAKE_CXX_FLAGS=-include cstdint -include limits",
      `-DCMAKE_INSTALL_PREFIX=${output}`,
    ]);
    await run(cmake, ["--build", "build", "--parallel", "4"]);
    await run(cmake, ["--install", "build"]);
    if (!(await hasSdk(output, pull))) throw Error("Prometheus SDK installation lacks requested components");
    await rm(sdk, { recursive: true, force: true });
    await rename(output, sdk);
    return sdk;
  } finally {
    try {
      if (staging) await rm(staging, { recursive: true, force: true });
    } finally {
      await release();
    }
  }
}
