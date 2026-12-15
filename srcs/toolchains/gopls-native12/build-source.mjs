/** Replays the preserved 2026-10-20 production source recipe. It builds a
 * host executable; the document's target GOOS/GOARCH remain provider inputs. */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readFile, writeFile, mkdir, mkdtemp, cp, rename, rm, readdir, chmod, stat } from "node:fs/promises";

const workspace = path.resolve(process.argv[2]),
  jobs = Number(process.argv[3]);
const load = (file) => import(pathToFileURL(path.join(workspace, file)));
const { digest } = await load("srcs/compiler/storage/content-identity.mjs");
const { runCommand } = await load("srcs/platform/process.mjs");
const { toolchainInventory, freezeToolchain } = await load("srcs/compiler/symbols/symbols-toolchain.mjs");
const { downloadEnvironment } = await load("srcs/platform/download-environment.mjs");
const directory = path.join(workspace, ".cache/toolchains/gopls-native12");
const recipes = path.join(workspace, "srcs/toolchains/gopls-native12");
const recipeBytes = await readFile(path.join(recipes, "recipe.json"));
const recipe = JSON.parse(recipeBytes),
  recipeSha256 = digest(recipeBytes);
const report = {
  version: 1,
  kind: "native-go-language-service-source-build",
  accepted: false,
  published: false,
  recipeSha256,
  phases: [],
};
await mkdir(directory, { recursive: true });
const sdk = path.resolve(
  process.env.AIRI_DOCS_GO_ROOT ?? path.join(workspace, ".cache/toolchains/go1234-local/go"),
);
const go = path.join(sdk, "bin/go");
const environment = {
  ...(await downloadEnvironment()),
  PATH: path.dirname(go) + path.delimiter + process.env.PATH,
  GOROOT: sdk,
  GIT_CEILING_DIRECTORIES: path.dirname(directory),
  GOTOOLCHAIN: "local",
  GOENV: "off",
  GOWORK: "off",
  CGO_ENABLED: "0",
  GOEXPERIMENT: "",
  GOOS: process.platform === "darwin" ? "darwin" : process.platform,
  GOARCH: { x64: "amd64", arm64: "arm64" }[process.arch] ?? process.arch,
  GOMAXPROCS: String(jobs),
  GOFLAGS: "-p=" + jobs,
  GOMODCACHE: path.join(workspace, ".cache/native-sources/gomod"),
  GOCACHE: path.join(directory, "go-build"),
  GOPROXY: process.env.GOPROXY || "https://goproxy.cn|https://proxy.golang.org|direct",
  GOSUMDB: "sum.golang.org",
};
const run = async (phase, command, args, cwd = directory) => {
  const began = performance.now();
  console.log("[gopls-native12] " + phase);
  const result = await runCommand(command, args, environment, { cwd, capture: true, forwardSignals: true });
  report.phases.push({ phase, elapsedMs: performance.now() - began });
  return result.stdout.trim();
};
async function writable(directory) {
  await chmod(directory, 0o755);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) await writable(file);
    else await chmod(file, (await stat(file)).mode | 0o200);
  }
}
let staging;
try {
  const version = await run("compiler-version", go, ["version"]);
  if (!version.startsWith("go version " + recipe.goVersion + " "))
    throw Error("native12 requires " + recipe.goVersion);
  for (const [file, expected] of Object.entries(recipe.patches))
    if (digest(await readFile(path.join(recipes, file))) !== expected)
      throw Error("native12 production patch differs: " + file);
  const original = JSON.parse(
    await run("original-gopls-module", go, [
      "mod",
      "download",
      "-json",
      recipe.upstream.module + "@" + recipe.upstream.version,
    ]),
  );
  if (
    original.Sum !== recipe.upstream.sum ||
    digest(await readFile(original.Zip)) !== recipe.upstream.zipSha256
  )
    throw Error("original gopls module differs from the production recipe");
  const source = path.join(directory, "source-" + recipeSha256.slice(0, 16));
  let prepared = await toolchainInventory(source).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!prepared) {
    staging = await mkdtemp(path.join(directory, "prepare-"));
    await cp(original.Dir, staging, { recursive: true });
    await writable(staging);
    await run(
      "apply-production-patch",
      "git",
      ["apply", "--whitespace=nowarn", path.join(recipes, "gopls.patch")],
      staging,
    );
    prepared = await toolchainInventory(staging);
    if (prepared.digest !== recipe.productionSourceDigest) throw Error("native12 production sources differ");
    await rename(staging, source);
    staging = null;
  }
  if (prepared.digest !== recipe.productionSourceDigest) throw Error("native12 production sources changed");
  const output = path.join(directory, "bin");
  await mkdir(output, { recursive: true });
  const server = path.join(output, "gopls"),
    helper = path.join(output, "native-assembler-facts");
  await run(
    "compile-gopls-native12",
    go,
    [
      "build",
      "-mod=readonly",
      "-trimpath",
      "-buildvcs=false",
      "-ldflags=-X main.version=" + recipe.version,
      "-o",
      server,
      ".",
    ],
    source,
  );
  const originalParser = path.join(sdk, "src/cmd/asm/internal/asm/parse.go");
  const parserBytes = await readFile(originalParser);
  if (digest(parserBytes) !== recipe.assembler.sourceSha256)
    throw Error("original Go assembler source differs");
  staging = await mkdtemp(path.join(directory, "assembler-"));
  const relative = "src/cmd/asm/internal/asm/parse.go",
    parser = path.join(staging, relative);
  await mkdir(path.dirname(parser), { recursive: true });
  await writeFile(parser, parserBytes);
  await run(
    "apply-assembler-patch",
    "git",
    ["apply", "--whitespace=nowarn", path.join(recipes, "assembler.patch")],
    staging,
  );
  const derivedBytes = await readFile(parser);
  if (digest(derivedBytes) !== recipe.assembler.derivedSha256) throw Error("native assembler source differs");
  const derived = path.join(directory, "native-assembler-parse.go");
  await writeFile(derived, derivedBytes);
  const overlay = path.join(directory, "assembler-overlay.json");
  await writeFile(overlay, JSON.stringify({ Replace: { [originalParser]: derived } }));
  await run("compile-native-assembler", go, [
    "build",
    "-trimpath",
    "-buildvcs=false",
    "-overlay=" + overlay,
    "-o",
    helper,
    "cmd/asm",
  ]);
  const actualVersion = await run("server-version", server, ["version"]);
  if (!actualVersion.endsWith(recipe.version)) throw Error("built gopls version differs from source recipe");
  const manifest = await freezeToolchain({
    command: server,
    version: recipe.version,
    roots: [output, sdk],
    sources: [
      {
        url: "https://proxy.golang.org/golang.org/x/tools/gopls/@v/v0.17.1.zip",
        moduleSum: recipe.upstream.sum,
      },
      { url: "https://go.dev/dl/go1.23.4.src.tar.gz", sha256: recipe.goSourceSha256 },
    ],
  });
  manifest.sourceBuild = {
    schema: "host-tool-source-build/1",
    recipeSha256,
    version: recipe.version,
    binarySha256: manifest.binarySha256,
    host: { platform: process.platform, arch: process.arch },
  };
  manifest.nativeAssemblerPatch = {
    kind: "actual-native-go-assembler-facts/12",
    helper: { command: helper, sha256: digest(await readFile(helper)) },
    originalSource: { file: originalParser, sha256: recipe.assembler.sourceSha256 },
    derivedSource: { file: derived, sha256: recipe.assembler.derivedSha256 },
  };
  const manifestFile = path.join(directory, "toolchain.json");
  await writeFile(manifestFile, JSON.stringify(manifest) + "\n");
  Object.assign(report, {
    status: "native12-source-built-not-accepted",
    sdkRoot: sdk,
    server: { command: server, version: recipe.version, sha256: manifest.binarySha256 },
    toolchain: { path: manifestFile, sha256: digest(await readFile(manifestFile)) },
  });
} catch (error) {
  report.status = "failed";
  report.error = error.stack;
  if (error.commandOutput) console.error(error.commandOutput);
  throw error;
} finally {
  if (staging) await rm(staging, { recursive: true, force: true });
  await writeFile(path.join(directory, "build-report.json"), JSON.stringify(report, null, 2) + "\n");
}
