/** Restore the SDK declared by the fixed C++ CMake SDK model when it is absent.
 * Existing registered SDKs remain inputs; source builds run only for missing
 * installations and keep their existing producer locks and host leases. */
import path from "node:path";
import { readFile, stat } from "node:fs/promises";
import { digest } from "../../storage/content-identity.mjs";
import { clangdResourceInventory } from "../../symbols/clangd/clangd-native-toolchain.mjs";
import { runCommand } from "../../../platform/process.mjs";
import { prepareCmakeRuntime } from "./index-cmake-installation.mjs";
import { prepareGcc10Headers } from "./index-cpp-sysroot-installation.mjs";
import { primaryRepository } from "../../space/space-config.mjs";
import { acquireCommandInputLock } from "../../command/inputs/command-acquisition-lock.mjs";
import { sdkCatalogue } from "../native-sdk-source-acquisition.mjs";

const prefixFlag = "-DCMAKE_PREFIX_PATH=";
const sdkDirectory = ".cache/toolchains/analysis-deps-local";
const recipeDirectory = "srcs/toolchains/clangd17-local";
const sdkFiles = [
  "bin/protoc",
  "lib/libprotobuf.a",
  "lib/libgflags.a",
  "lib/libglog.a",
  "lib/libbrpc.a",
  "lib/libbraft.a",
  "lib/libisal.a",
  "lib/libprometheus-cpp-core.a",
  "include/boost/version.hpp",
  "include/cppconn/version_info.h",
  "include/cpptoml.h",
  "lib/cmake/gflags/gflags-config.cmake",
];
const stages = [
  [
    "build-analysis-deps",
    "build-report.json",
    "native-cmake-dependencies-source-rebuilt",
    [
      "bin/protoc",
      "lib/libprotobuf.a",
      "lib/libgflags.a",
      "lib/libglog.a",
      "lib/libbrpc.a",
      "lib/libbraft.a",
      "lib/cmake/gflags/gflags-config.cmake",
    ],
  ],
  [
    "extend-analysis-deps",
    "extra-report.json",
    "native-project-extra-dependencies-source-rebuilt",
    ["lib/libisal.a", "lib/libprometheus-cpp-core.a", "include/cpptoml.h"],
  ],
  [
    "rebuild-public-sdk-headers",
    "public-headers-report.json",
    "native-public-sdk-headers-source-rebuilt",
    ["include/boost/version.hpp", "include/cppconn/version_info.h"],
  ],
];

function statOptional(file) {
  return stat(file).catch((error) => {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return null;
    throw error;
  });
}
async function hasFiles(directory, files) {
  return (await Promise.all(files.map((file) => statOptional(path.join(directory, file))))).every((file) =>
    file?.isFile(),
  );
}

async function stageReport(directory, reportName) {
  try {
    return JSON.parse(await readFile(path.join(directory, reportName)));
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
}

async function sdkRecipeDigests(root) {
  const scripts = await Promise.all(
    stages.map(([producer]) => readFile(path.join(root, recipeDirectory, producer + ".py"), "utf8")),
  );
  const previousLayout = (script) =>
    script.replaceAll(recipeDirectory + "/", "site/toolchains/clangd17-local/");
  // Reports predating the directory move pin the same producers at site/.
  const base = scripts[0];
  const baseDigest = digest(base);
  const previousBaseDigest = digest(previousLayout(base));
  return new Map(
    stages.map(([producer], index) => {
      const script = scripts[index];
      const previous = previousLayout(script).replaceAll(baseDigest, previousBaseDigest);
      return [producer, new Set([digest(script), digest(previous)])];
    }),
  );
}

async function completedSdk(directory, prefix, catalogueHash, recipeRoot) {
  if (!(await hasFiles(prefix, sdkFiles))) return false;
  const recipes = recipeRoot ? await sdkRecipeDigests(recipeRoot) : null;
  for (const [producer, reportName, status] of stages) {
    const report = await stageReport(directory, reportName);
    if (report?.status !== status || report.prefix !== prefix || report.catalogueSha256 !== catalogueHash)
      return false;
    if (recipes && !recipes.get(producer).has(report.execution?.sha256)) return false;
  }
  return true;
}

async function prepareLocalSdk(root, directory, prefix, catalogueHash, signal) {
  const release = await acquireCommandInputLock(directory + ".install.lock", { signal });
  try {
    for (const [producer, reportName, status, required] of stages) {
      const report = await stageReport(directory, reportName);
      if (
        report?.status === status &&
        report.prefix === prefix &&
        report.catalogueSha256 === catalogueHash &&
        (await hasFiles(prefix, required))
      )
        continue;
      await runCommand(process.execPath, [path.join(root, recipeDirectory, producer + ".mjs")], process.env, {
        cwd: root,
        signal,
        forwardSignals: true,
      });
    }
  } finally {
    await release();
  }
}

export async function prepareCppSdkInstallation(root, configuration, { signal } = {}) {
  const clangd = configuration.clangd;
  if (!configuration.frozenHeaders || clangd?.buildSystem !== "cmake") return [];
  const headers = (await sdkCatalogue(root)).installation?.installedHeaders;
  if (
    !headers ||
    headers.path !== configuration.frozenHeaders.path ||
    headers.sha256 !== configuration.frozenHeaders.sha256
  )
    return [];
  const prefixes = [
    ...new Set(
      [
        ...(clangd.cmakeArgs ?? [])
          .filter((arg) => arg.startsWith(prefixFlag))
          .flatMap((arg) => arg.slice(prefixFlag.length).split(";")),
        ...(clangd.cmakeEnvironment?.CMAKE_PREFIX_PATH ?? "").split(path.delimiter),
      ].filter(Boolean),
    ),
  ];
  for (const prefix of prefixes) if (path.isAbsolute(prefix) && (await hasFiles(prefix, sdkFiles))) return [];
  if (process.platform !== "linux" || process.arch !== "x64")
    throw Error(
      "the declared C++ SDK source recipe targets Linux x64; this host has no compatible installed SDK",
    );
  const directory = path.join(root, sdkDirectory);
  let prefix = path.join(directory, "prefix");
  const catalogueHash = digest(await readFile(path.join(root, "config/native-sdk-sources.json")));
  if (!(await completedSdk(directory, prefix, catalogueHash))) {
    const primary = primaryRepository(root),
      shared = path.join(primary, sdkDirectory),
      sharedPrefix = path.join(shared, "prefix");
    if (primary !== root && (await completedSdk(shared, sharedPrefix, catalogueHash, root)))
      prefix = sharedPrefix;
    else await prepareLocalSdk(root, directory, prefix, catalogueHash, signal);
  }
  const previousSdk = clangd.protocCommand ? path.dirname(path.dirname(clangd.protocCommand)) : null;
  const replacements =
    previousSdk && prefixes.includes(previousSdk) && previousSdk !== prefix
      ? [{ from: previousSdk, to: prefix }]
      : [];
  const selectedPrefixes = [prefix, ...prefixes.filter((item) => item !== prefix && item !== previousSdk)];
  clangd.cmakeArgs = [
    ...(clangd.cmakeArgs ?? []).filter((arg) => !arg.startsWith(prefixFlag)),
    prefixFlag + selectedPrefixes.join(";"),
  ];
  clangd.cmakeEnvironment = {
    ...clangd.cmakeEnvironment,
    CMAKE_PREFIX_PATH: selectedPrefixes.join(path.delimiter),
  };
  clangd.protocCommand = path.join(prefix, "bin/protoc");
  clangd.protocSha256 = digest(await readFile(clangd.protocCommand));
  const inputs = (clangd.nativeToolchain?.inputs ?? []).filter(
    (input) =>
      ![prefix, ...replacements.map((item) => item.from)].some((old) =>
        input.directory.startsWith(old + path.sep),
      ),
  );
  if (clangd.nativeToolchain?.compileArguments === undefined) {
    const headers = await prepareGcc10Headers(root, { signal });
    const flags = ["-nostdinc++", ...headers.flatMap((directory) => ["-isystem", directory])];
    clangd.nativeToolchain = { ...clangd.nativeToolchain, compileArguments: flags };
    clangd.cmakeEnvironment.CXXFLAGS = [
      clangd.cmakeEnvironment.CXXFLAGS,
      flags
        .map((part) => (part.startsWith("-") ? part : "'" + part.replaceAll("'", "'\\''") + "'"))
        .join(" "),
      "-include cstdint -include limits",
    ]
      .filter(Boolean)
      .join(" ");
    for (const directory of headers) {
      const actual = await clangdResourceInventory(directory);
      inputs.push({ directory: actual.root, role: "headers", digest: actual.digest });
    }
  }
  if (!clangd.cmakeCommand) {
    const cmake = await prepareCmakeRuntime(root, { signal });
    clangd.cmakeCommand = cmake.command;
    clangd.cmakeSha256 = cmake.sha256;
  }
  for (const [relative, role] of [
    ["include", "headers"],
    ["lib/cmake", "configuration"],
    ["lib/pkgconfig", "configuration"],
    ["share/pkgconfig", "configuration"],
  ]) {
    const source = path.join(prefix, relative);
    if (!(await statOptional(source))) continue;
    const actual = await clangdResourceInventory(source);
    inputs.push({ directory: actual.root, role, digest: actual.digest });
  }
  clangd.nativeToolchain = { ...clangd.nativeToolchain, inputs };
  return replacements;
}
