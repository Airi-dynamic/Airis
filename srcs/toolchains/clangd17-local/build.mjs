/** Rebuild the reviewed native variant from original sources in this workspace.
 * Produces a candidate and native controls. Never changes an accepted index,
 * toolchain contract or lock, and never imports old objects or executables. */
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createReadStream, createWriteStream } from "node:fs";
import {
  readFile,
  writeFile,
  mkdir,
  mkdtemp,
  rename,
  copyFile,
  readdir,
  stat,
  lstat,
  realpath,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { acquireHostMemory } from "../../compiler/execution/resources/host-memory-budget.mjs";
import { acquireBuildLock } from "../../platform/build-lock.mjs";
import { clangdResourceInventory } from "../../compiler/symbols/clangd/clangd-native-toolchain.mjs";
import { canonical, keyOf } from "../../compiler/storage/content-identity.mjs";
import { acquireLlvmSource } from "./acquire-llvm-source.mjs";
import { nativeBuildEnvironment } from "../../compiler/execution/native/native-build-environment.mjs";
const exec = promisify(execFile),
  workspace = fileURLToPath(new URL("../../../", import.meta.url));
const here = path.dirname(fileURLToPath(import.meta.url));
const sourceRecipe = JSON.parse(await readFile(path.join(here, "recipe.json"), "utf8"));
const root = path.join(workspace, ".cache/toolchains/clangd17-frozen-2"),
  source = path.join(root, "source");
let activeSource = source;
const archive = path.join(workspace, ".cache/native-sources/llvm-888437e1-build-source.tar.gz");
const archiveHash = sourceRecipe.sourceArchiveSha256;
const upstreamHash = sourceRecipe.upstreamArchiveSha256;
const args = process.argv.slice(2),
  resume = args.includes("--resume");
if (args.some((arg) => arg !== "--resume")) throw Error("usage: build.mjs [--resume]");
await mkdir(root, { recursive: true });
const unlock = await acquireBuildLock(path.join(root, "build.lock"));
const abort = new AbortController();
let active;
const cancel = () => {
  abort.abort();
  if (active)
    try {
      process.kill(-active.pid, "SIGTERM");
    } catch {}
};
process.once("SIGINT", cancel);
process.once("SIGTERM", cancel);
let memory, log, environment;
const report = {
  version: 1,
  kind: "local-native-toolchain",
  accepted: false,
  published: false,
  upstreamCommit: sourceRecipe.upstreamCommit,
  upstreamArchiveSha256: upstreamHash,
  sourceArchiveSha256: archiveHash,
  producerSha256: await sha(fileURLToPath(import.meta.url)),
  sourceRecipeSha256: await sha(path.join(here, "recipe.json")),
  startedAt: new Date().toISOString(),
  phases: [],
};
async function sha(file) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest("hex");
}
async function filesUnder(dir) {
  const files = [];
  for (const row of await readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, row.name);
    if (row.isDirectory()) files.push(...(await filesUnder(file)));
    else if (row.isFile()) files.push(file);
    else throw Error("non-source archive entry: " + file);
  }
  return files.sort();
}
async function manifest() {
  const rows = [];
  for (const file of await filesUnder(activeSource)) {
    if (file === path.join(activeSource, ".native-source.json")) continue;
    rows.push([path.relative(activeSource, file), await sha(file)]);
  }
  return rows;
}
async function step(phase, command, argv, cwd = activeSource, { allowFailure = false } = {}) {
  abort.signal.throwIfAborted();
  const began = Date.now(),
    row = { phase, command, argv, cwd };
  report.phases.push(row);
  console.log("[native-build] " + phase);
  await writeFile(path.join(root, "build-report.json"), JSON.stringify(report, null, 2));
  const code = await new Promise((resolve, reject) => {
    const child = spawn(command, argv, {
      cwd,
      detached: true,
      env: { ...environment, GIT_CEILING_DIRECTORIES: root },
      stdio: ["ignore", "pipe", "pipe"],
    });
    active = child;
    let latest = "";
    const observe = (bytes) => {
      log.write(bytes);
      const matches = bytes.toString().match(/\[\d+\/\d+\][^\r\n]*/g);
      if (matches?.length) latest = matches.at(-1);
    };
    child.stdout.on("data", observe);
    child.stderr.on("data", observe);
    const progress = setInterval(
      () =>
        console.log(
          "[native-build] " + phase + " " + Math.floor((Date.now() - began) / 1000) + "s " + latest,
        ),
      30000,
    );
    child.once("error", (error) => {
      clearInterval(progress);
      active = null;
      reject(error);
    });
    child.once("close", (code) => {
      clearInterval(progress);
      active = null;
      resolve(code);
    });
  });
  Object.assign(row, { elapsedMs: Date.now() - began, exitCode: code });
  abort.signal.throwIfAborted();
  if (code !== 0 && !allowFailure) throw Error("native build phase failed: " + phase + " (" + code + ")");
  return code;
}
try {
  log = createWriteStream(path.join(root, "build.log"), { flags: "a" });
  environment = await nativeBuildEnvironment(workspace, { signal: abort.signal });
  await acquireLlvmSource(workspace, "clangd", { signal: abort.signal });
  if ((await sha(archive)) !== archiveHash) throw Error("local original-source archive differs");
  const patches = Object.keys(sourceRecipe.patches).map((file) => path.join(here, "..", file));
  for (const [file, expected] of Object.entries({
    ...sourceRecipe.patches,
    ...sourceRecipe.supportingSources,
  }))
    if ((await sha(path.join(here, "..", file))) !== expected)
      throw Error("clangd production source differs from its recipe: " + file);
  report.patches = await Promise.all(
    patches.map(async (file) => ({ file: path.relative(workspace, file), sha256: await sha(file) })),
  );
  const sourceStamp = path.join(source, ".native-source.json");
  if (!resume) {
    if (
      await lstat(source).catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      })
    )
      throw Error("prepared source already exists; use --resume");
    activeSource = await mkdtemp(path.join(root, "prepare-"));
    await step("extract-original-sources", "tar", ["-xzf", archive, "-C", activeSource], root);
    const fixtures = path.join(activeSource, "clang-tools-extra/clangd/index/dex/dexp");
    await copyFile(
      path.join(activeSource, "clang-tools-extra/clangd/index/dex/Dex.cpp"),
      path.join(fixtures, "Dex.upstream.cpp"),
    );
    for (const patch of patches) {
      await step("check-" + path.basename(path.dirname(patch)) + "-" + path.basename(patch), "git", [
        "apply",
        "--no-index",
        "--check",
        patch,
      ]);
      await step("apply-" + path.basename(path.dirname(patch)) + "-" + path.basename(patch), "git", [
        "apply",
        "--no-index",
        patch,
      ]);
    }
    for (const file of ["DexStability.cpp", "Fixture.cmake"])
      await copyFile(path.join(here, "../clangd17-deterministic-ties", file), path.join(fixtures, file));
    const files = await manifest();
    await writeFile(
      path.join(activeSource, ".native-source.json"),
      canonical({ archiveHash, patches: report.patches, files }),
    );
    await rename(activeSource, source);
    activeSource = source;
  } else {
    const prepared = JSON.parse(await readFile(sourceStamp, "utf8"));
    const patches = prepared.patches.map(({ file, sha256 }) => ({
      file: file.replace(/^site\/toolchains\//u, "srcs/toolchains/"),
      sha256,
    }));
    if (
      prepared.archiveHash !== archiveHash ||
      canonical(patches) !== canonical(report.patches) ||
      canonical(prepared.files) !== canonical(await manifest())
    )
      throw Error("native source resume evidence differs");
  }
  report.preparedSourcesSha256 = await sha(sourceStamp);
  memory = await acquireHostMemory({
    requestedBytes: 17 * 2 ** 30,
    minimumBytes: 5 * 2 ** 30,
    purpose: "clangd-source-build",
    scope: root,
  });
  const jobs = Math.max(
    1,
    Math.min(8, os.availableParallelism(), Math.floor((memory.bytes - 2 ** 30) / (2 * 2 ** 30))),
  );
  report.resources = { jobs, linkJobs: 1, reservedBytes: memory.bytes };
  const tools = {};
  for (const tool of ["c++", "cc", "cmake", "ninja"]) {
    const executable = (await exec("sh", ["-c", "command -v " + tool], { env: environment })).stdout.trim();
    tools[tool] = { path: await realpath(executable), sha256: await sha(await realpath(executable)) };
  }
  report.tools = tools;
  // GCC 15 no longer supplies cstdint through unrelated standard headers.
  // Keep the upstream source untouched and declare that build input explicitly.
  const options = [
    ...sourceRecipe.options,
    "-DCMAKE_C_COMPILER=" + tools.cc.path,
    "-DCMAKE_CXX_COMPILER=" + tools["c++"].path,
  ];
  report.recipe = keyOf(report.preparedSourcesSha256, tools, options);
  const build = path.join(root, "build-" + report.recipe.slice(0, 16));
  report.build = build;
  await step(
    "configure",
    tools.cmake.path,
    ["-S", path.join(source, "llvm"), "-B", build, "-G", "Ninja", ...options],
    root,
  );
  await step(
    "compile",
    tools.cmake.path,
    ["--build", build, "--parallel", String(jobs), "--target", ...sourceRecipe.targets],
    root,
  );
  await step("native-tie-control", path.join(build, "bin/clangd-dex-stability"), [], root);
  const negative = await step(
    "upstream-negative-control",
    path.join(build, "bin/clangd-dex-stability-upstream"),
    [],
    root,
    { allowFailure: true },
  );
  if (negative !== 1) throw Error("upstream native control did not reproduce the tie instability");
  if (
    (await sha(sourceStamp)) !== report.preparedSourcesSha256 ||
    canonical(JSON.parse(await readFile(sourceStamp, "utf8")).files) !== canonical(await manifest())
  )
    throw Error("native sources changed while building");
  report.artifacts = [];
  for (const name of ["clangd", "clangd-dex-stability", "clangd-dex-stability-upstream"]) {
    const file = path.join(build, "bin", name);
    report.artifacts.push({ file, bytes: (await stat(file)).size, sha256: await sha(file) });
  }
  const resource = await clangdResourceInventory(path.join(build, "lib/clang/17"));
  report.compilerResources = {
    directory: resource.root,
    digest: resource.digest,
    files: resource.files.length,
    bytes: resource.files.reduce((sum, file) => sum + file.bytes, 0),
  };
  report.sourceBuild = {
    schema: "host-tool-source-build/1",
    recipeSha256: report.sourceRecipeSha256,
    version: sourceRecipe.version,
    binarySha256: report.artifacts.find((row) => path.basename(row.file) === "clangd").sha256,
    buildIdentity: report.recipe,
    host: { platform: process.platform, arch: process.arch },
  };
  report.status = "built-native-controls-passed-not-accepted";
} catch (error) {
  report.status = abort.signal.aborted ? "cancelled" : "failed";
  report.error = error.stack;
  process.exitCode = 1;
} finally {
  await new Promise((resolve) => (log ? log.end(resolve) : resolve()));
  await memory?.release();
  process.off("SIGINT", cancel);
  process.off("SIGTERM", cancel);
  report.finishedAt = new Date().toISOString();
  await writeFile(path.join(root, "build-report.json"), JSON.stringify(report, null, 2));
  await unlock();
}
console.log("[native-build] " + report.status);
