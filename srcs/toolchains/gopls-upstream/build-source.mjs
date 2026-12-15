/** A read-only gopls build. Keep the downloaded module pristine and supply
 * the snapshot-local cache changes to the Go compiler through -overlay. */
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readFile, writeFile, mkdir } from "node:fs/promises";

const root = path.resolve(process.argv[2]),
  jobs = Number(process.argv[3]);
const { applyPatch, parsePatch } = createRequire(path.join(root, "srcs/package.json"))("diff");
const load = (file) => import(pathToFileURL(path.join(root, file)));
const { digest } = await load("srcs/compiler/storage/content-identity.mjs");
const { runCommand } = await load("srcs/platform/process.mjs");
const { freezeToolchain } = await load("srcs/compiler/symbols/symbols-toolchain.mjs");
const { downloadEnvironment } = await load("srcs/platform/download-environment.mjs");
const bytes = await readFile(path.join(root, "srcs/toolchains/gopls-upstream/recipe.json"));
const recipe = JSON.parse(bytes),
  recipeSha256 = digest(bytes);
const { SNAPSHOT_GO_DIRECTORY } = await load("srcs/compiler/symbols/go/go-source-build-identity.mjs");
const directory = path.join(root, SNAPSHOT_GO_DIRECTORY);
const sdk = process.env.AIRI_DOCS_GO_ROOT,
  go = path.join(sdk, "bin/go"),
  output = path.join(directory, "bin");
await mkdir(output, { recursive: true });
const environment = {
  ...(await downloadEnvironment()),
  PATH: path.dirname(go) + path.delimiter + process.env.PATH,
  GOROOT: sdk,
  GOENV: "off",
  GOWORK: "off",
  GOTOOLCHAIN: "local",
  CGO_ENABLED: "0",
  GOOS: process.platform,
  GOARCH: process.arch === "x64" ? "amd64" : process.arch,
  GOMAXPROCS: String(jobs),
  GOFLAGS: "-p=" + jobs,
  GOBIN: output,
  GOMODCACHE: path.join(root, ".cache/native-sources/gomod"),
  GOCACHE: path.join(directory, "go-build"),
  GOPROXY: process.env.GOPROXY || "https://goproxy.cn|https://proxy.golang.org|direct",
  GOSUMDB: "sum.golang.org",
};
const run = (command, args, cwd = directory) =>
  runCommand(command, args, environment, { cwd, capture: true, forwardSignals: true });
const report = { version: 1, recipeSha256, accepted: false, published: false };
try {
  const version = (await run(go, ["version"])).stdout.trim();
  if (!version.startsWith("go version " + recipe.goVersion + " "))
    throw Error("upstream gopls requires " + recipe.goVersion);
  const module = recipe.upstream.module + "@" + recipe.upstream.version;
  // Give the Go command both authenticated checksums even on a completely
  // offline rebuild. Dependencies still use the original module's go.sum.
  const prefix = recipe.upstream.module + " " + recipe.upstream.version;
  await writeFile(
    path.join(directory, "go.mod"),
    `module docs.local/gopls-producer\n\ngo 1.23.4\n\nrequire ${prefix}\n`,
  );
  await writeFile(
    path.join(directory, "go.sum"),
    `${prefix} ${recipe.upstream.sum}\n${prefix}/go.mod ${recipe.upstream.goModSum}\n`,
  );
  const original = JSON.parse((await run(go, ["mod", "download", "-json", module])).stdout);
  if (
    original.Sum !== recipe.upstream.sum ||
    original.GoModSum !== recipe.upstream.goModSum ||
    digest(await readFile(original.Zip)) !== recipe.upstream.zipSha256
  )
    throw Error("original gopls module differs from the source recipe");
  const patch = await readFile(path.join(root, "srcs/toolchains/gopls-upstream/snapshot.patch"), "utf8");
  if (digest(patch) !== recipe.patchSha256) throw Error("gopls snapshot patch changed");
  const overlay = path.join(directory, "overlay.json");
  const Replace = {};
  for (const change of parsePatch(patch)) {
    const file = path.join(original.Dir, "internal/cache", path.basename(change.oldFileName));
    const source = applyPatch(await readFile(file, "utf8"), change);
    if (!source) throw Error("cannot apply gopls snapshot patch");
    const updated = path.join(directory, path.basename(file));
    await writeFile(updated, source);
    Replace[file] = updated;
  }
  await writeFile(overlay, JSON.stringify({ Replace }));
  const command = path.join(output, "gopls");
  await run(
    go,
    ["build", "-mod=readonly", "-overlay=" + overlay, ...recipe.buildFlags, "-o", command, "."],
    original.Dir,
  );
  const manifest = await freezeToolchain({
    command,
    version: recipe.version,
    roots: [output, sdk],
    sources: [
      {
        url: "https://proxy.golang.org/golang.org/x/tools/gopls/@v/v0.17.1.zip",
        moduleSum: recipe.upstream.sum,
        patchSha256: recipe.patchSha256,
      },
    ],
  });
  manifest.sourceBuild = {
    schema: "host-tool-source-build/1",
    recipeSha256,
    version: recipe.version,
    binarySha256: manifest.binarySha256,
    host: { platform: process.platform, arch: process.arch },
  };
  await writeFile(path.join(directory, "toolchain.json"), JSON.stringify(manifest) + "\n");
  Object.assign(report, {
    status: "snapshot-gopls-source-built-not-accepted",
    server: { command, version: recipe.version, sha256: manifest.binarySha256 },
  });
} catch (error) {
  report.status = "failed";
  report.error = error.stack;
  if (error.commandOutput) console.error(error.commandOutput);
  throw error;
} finally {
  await writeFile(path.join(directory, "build-report.json"), JSON.stringify(report, null, 2) + "\n");
}
