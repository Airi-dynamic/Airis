/** Re-create the accepted generated-source objects from original Git/proto
 * inputs and freshly built generators. Never imports a remote CAS or changes
 * the frozen manifest/proof. Both runs must match every old output byte. */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir, readFile, writeFile, mkdtemp, rm, realpath } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { spawn } from "node:child_process";
import { sdkCatalogue } from "../../compiler/index/native-sdk-source-acquisition.mjs";
import { digest } from "../../compiler/storage/content-identity.mjs";
import { ContentStore } from "../../compiler/storage/store.mjs";
import { cachePath } from "../../compiler/storage/cache/cache-layout.mjs";
import { captureGitSnapshot } from "../../compiler/symbols/symbols-snapshot.mjs";
import { generatedGoLayout } from "../../compiler/symbols/go/symbols-generated-go-snapshot.mjs";
import { acquireHostMemory } from "../../compiler/execution/resources/host-memory-budget.mjs";
import { acquireBuildLock } from "../../platform/build-lock.mjs";
const root = fileURLToPath(new URL("../../../", import.meta.url)),
  base = path.join(root, ".cache/toolchains/native-inputs");
const id = process.argv[2] ?? (await sdkCatalogue(root)).installation?.generatedGoProject;
if (!id || process.argv.length > 3) throw Error("usage: restore-generated-go.mjs [project-id]");
await mkdir(base, { recursive: true });
const release = await acquireBuildLock(path.join(base, "build.lock"));
let memory, child, stage, log;
const abort = new AbortController();
const cancel = () => {
  abort.abort();
  if (child)
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {}
};
process.once("SIGINT", cancel);
process.once("SIGTERM", cancel);
const report = { version: 1, project: id, accepted: false, published: false, phases: [], runs: [] };
const environment = {
  ...process.env,
  GOTOOLCHAIN: "local",
  GOMAXPROCS: "2",
  GOFLAGS: "-p=2",
  GOBIN: path.join(base, "go-bin"),
  GOCACHE: path.join(base, "go-build"),
  GOPATH: path.join(root, ".cache/native-sources/gopath"),
  GOMODCACHE: path.join(root, ".cache/native-sources/gomod"),
};
async function run(label, command, argv, { cwd = base } = {}) {
  abort.signal.throwIfAborted();
  const began = performance.now();
  console.log("[generated-go] " + label);
  let stdout = "";
  const code = await new Promise((resolve, reject) => {
    child = spawn(command, argv, {
      cwd,
      env: environment,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (b) => {
      stdout += b;
      log.write(b);
    });
    child.stderr.on("data", (b) => log.write(b));
    const timer = setInterval(
      () =>
        console.log("[generated-go] " + label + " " + Math.floor((performance.now() - began) / 1000) + "s"),
      30000,
    );
    child.once("error", (e) => {
      clearInterval(timer);
      child = null;
      reject(e);
    });
    child.once("close", (code) => {
      clearInterval(timer);
      child = null;
      resolve(code);
    });
  });
  report.phases.push({ label, command, argv, cwd, exitCode: code, elapsedMs: performance.now() - began });
  abort.signal.throwIfAborted();
  if (code !== 0) throw Error(label + " failed (" + code + "); inspect generated-go.log");
  return stdout.trim();
}
try {
  log = createWriteStream(path.join(base, "generated-go.log"), { flags: "a" });
  memory = await acquireHostMemory({
    requestedBytes: 3 * 2 ** 30,
    minimumBytes: 2 * 2 ** 30,
    purpose: "generated-go-original-recovery",
    scope: base,
  });
  report.resources = { memoryBytes: memory.bytes, goWorkers: 2 };
  const project = JSON.parse(await readFile(path.join(root, "symbols.lock.json"))).projects[id];
  if (!project?.configuration?.generatedSourceAsset)
    throw Error("project has no accepted generated-source recipe");
  const reference = project.configuration.generatedSourceAsset;
  const manifestFile = path.resolve(root, reference.manifest.path);
  if (
    !manifestFile.startsWith(path.join(root, "assets/symbol-dependencies") + path.sep) ||
    (await realpath(manifestFile)) !== manifestFile
  )
    throw Error("unsafe generation manifest");
  const manifestBytes = await readFile(manifestFile);
  if (digest(manifestBytes) !== reference.manifest.sha256) throw Error("generation manifest differs");
  const manifest = JSON.parse(manifestBytes);
  if (
    JSON.stringify(manifest.tools?.map((tool) => tool.version)) !==
    JSON.stringify(["libprotoc 3.6.1", "protoc-gen-go v1.33.0", "protoc-gen-go-grpc 1.3.0"])
  )
    throw Error("generation recipe needs different original tool sources");
  const headers = JSON.parse(await readFile(path.join(base, "headers-report.json")));
  if (headers.status !== "headers-rebuilt-verified") throw Error("regenerate original headers first");
  const protoc = headers.protoc.file;
  if (digest(await readFile(protoc)) !== headers.protoc.sha256) throw Error("local rebuilt protoc changed");
  const cache = cachePath(root, "symbols"),
    store = new ContentStore(cache);
  report.cacheRoot = cache;
  const { generatedSourceAsset: _generated, ...configuration } = project.configuration;
  const original = await captureGitSnapshot({
    root,
    cache,
    id,
    project: { ...project, configuration },
    frozenHeaderDirectory: headers.directory,
  });
  if (
    original.digest !== manifest.baseSnapshot ||
    original.project !== manifest.project ||
    original.revision !== manifest.revision
  )
    throw Error("original snapshot differs from accepted generation input");
  const recipe = await store.get(manifest.recipe.sha256);
  if (!recipe || original.files[manifest.recipe.file]?.hash !== manifest.recipe.sha256)
    throw Error("original generation recipe differs");
  const { prefix } = generatedGoLayout(manifest, recipe.toString());
  stage = await mkdtemp(path.join(base, "go-recovery-"));
  const inputs = path.join(stage, "inputs");
  await mkdir(inputs);
  for (const item of manifest.inputs) {
    if (
      !/^[A-Za-z0-9_./-]+$/.test(item.local) ||
      item.local.split("/").includes("..") ||
      path.isAbsolute(item.local)
    )
      throw Error("unsafe proto path");
    const bytes =
      item.provenance === "exact-historical-git-snapshot"
        ? await store.get(original.files[item.file]?.hash)
        : await readFile(path.join(base, "sources/protobuf/src", item.file));
    if (!bytes || digest(bytes) !== item.sha256 || bytes.length !== item.bytes)
      throw Error("original proto differs: " + item.file);
    const file = path.join(inputs, item.local);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
    if ((await store.put(bytes)) !== item.sha256) throw Error("proto address differs");
  }
  report.goVersion = await run("go-version", "go", ["version"]);
  await run("build-protoc-gen-go", "go", ["install", "google.golang.org/protobuf/cmd/protoc-gen-go@v1.33.0"]);
  await run("build-protoc-gen-go-grpc", "go", [
    "install",
    "google.golang.org/grpc/cmd/protoc-gen-go-grpc@v1.3.0",
  ]);
  const go = path.join(environment.GOBIN, "protoc-gen-go"),
    grpc = path.join(environment.GOBIN, "protoc-gen-go-grpc");
  report.tools = [];
  for (const [command, expected] of [
    [protoc, "libprotoc 3.6.1"],
    [go, "protoc-gen-go v1.33.0"],
    [grpc, "protoc-gen-go-grpc 1.3.0"],
  ]) {
    const version = await run("verify-generator", command, ["--version"]);
    if (version !== expected) throw Error("wrong generator: " + version);
    report.tools.push({ command, version, sha256: digest(await readFile(command)) });
  }
  report.modules = await run("generator-source-modules", "go", ["version", "-m", go, grpc]);
  const authored = manifest.inputs
    .filter((item) => item.provenance === "exact-historical-git-snapshot")
    .map((item) => item.local);
  const contents = new Map();
  for (let pass = 0; pass < 2; pass++) {
    const output = path.join(stage, "run-" + pass);
    await mkdir(output);
    const argv = [
      "--proto_path=" + inputs,
      "--plugin=protoc-gen-go=" + go,
      "--plugin=protoc-gen-go-grpc=" + grpc,
      "--go_out=" + output,
      "--go_opt=paths=source_relative",
      "--go-grpc_out=" + output,
      "--go-grpc_opt=paths=source_relative",
      ...authored,
    ];
    const began = performance.now();
    await run("generate-pass-" + pass, protoc, argv, { cwd: inputs });
    for (const item of manifest.outputs) {
      if (!item.file.startsWith(prefix) || !/^\w+(?:_grpc)?\.pb\.go$/.test(item.file.slice(prefix.length)))
        throw Error("unsafe generated output");
      const bytes = await readFile(path.join(output, item.file.slice(prefix.length)));
      if (bytes.length !== item.bytes || digest(bytes) !== item.sha256)
        throw Error("regenerated bytes differ from accepted output: " + item.file);
      contents.set(item.sha256, bytes);
    }
    report.runs.push({ argv, elapsedMs: performance.now() - began, outputs: manifest.outputs });
  }
  for (const [hash, bytes] of contents)
    if ((await store.put(bytes)) !== hash) throw Error("generated CAS address differs");
  const complete = await captureGitSnapshot({
    root,
    cache,
    id,
    project,
    frozenHeaderDirectory: headers.directory,
  });
  report.snapshot = complete.digest;
  report.manifest = reference.manifest;
  report.files = manifest.outputs.length;
  report.bytes = manifest.outputs.reduce((sum, row) => sum + row.bytes, 0);
  report.status = "generated-objects-rebuilt-and-snapshot-verified";
  console.log(
    JSON.stringify({
      status: report.status,
      files: report.files,
      bytes: report.bytes,
      snapshot: report.snapshot,
      accepted: false,
    }),
  );
} catch (error) {
  report.status = abort.signal.aborted ? "cancelled" : "failed";
  report.error = error.stack;
  process.exitCode = 1;
} finally {
  await new Promise((resolve) => (log ? log.end(resolve) : resolve()));
  await memory?.release();
  await writeFile(path.join(base, "generated-go-report.json"), JSON.stringify(report, null, 2) + "\n");
  if (stage && report.status === "generated-objects-rebuilt-and-snapshot-verified")
    await rm(stage, { recursive: true, force: true });
  await release();
  process.off("SIGINT", cancel);
  process.off("SIGTERM", cancel);
}
