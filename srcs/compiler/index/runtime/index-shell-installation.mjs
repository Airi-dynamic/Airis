/** Restore the Bash parser used by the Shell index provider. */
import path from "node:path";
import { homedir } from "node:os";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { digest, keyOf } from "../../storage/content-identity.mjs";
import { atomicWrite } from "../../storage/store.mjs";
import { acquireCommandInputLock } from "../../command/inputs/command-acquisition-lock.mjs";
import { prepareGoSdkInstallation } from "../go/index-go-sdk-installation.mjs";
import { downloadEnvironment } from "../../../platform/download-environment.mjs";
import { runCommand } from "../../../platform/process.mjs";

const adapter = "srcs/compiler/providers/shell_native.go";
const moduleName = "mvdan.cc/sh/v3";
const version = "v3.10.0";
const sourceCommit = "392da98b03853d889822bc2f62d61f4f92f37fa4";
const moduleSum = "h1:v9z7N1DLZ7owyLM/SXZQkBSXcwr2IGMm2LY2pmhVXj4=";
const goModSum = "h1:z/mSSVyLFGZzqb3ZIKojjyqIx/xbmz/UHdCSv9HmqXY=";
const archiveSha256 = "f0583c88844c6f942dd94901d238ebb3349c40a5956cde1d4c662a49339a3d2a";
const binaryName = "shell-symbols-" + version;

async function optional(read) {
  try {
    return await read();
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code) || error instanceof SyntaxError) return null;
    throw error;
  }
}

async function matchingBinary(command, sha256) {
  const bytes = await optional(() => readFile(command));
  if (bytes && digest(bytes) === sha256) return { command, sha256 };
}

async function installedShellParser(parent, parser, adapterSha256) {
  const entries = (await optional(() => readdir(parent, { withFileTypes: true }))) ?? [];
  for (const entry of entries.toSorted((a, b) => b.name.localeCompare(a.name))) {
    if (!entry.isDirectory() || !entry.name.startsWith("shell-native-")) continue;
    const directory = path.join(parent, entry.name);
    const report = await optional(async () =>
      JSON.parse(await readFile(path.join(directory, "build-report.json"))),
    );
    if (
      report?.passed !== true ||
      report.upstream?.Origin?.Hash !== parser.sourceCommit ||
      report.adapterSha256 !== adapterSha256
    )
      continue;
    const installed = await matchingBinary(path.join(directory, "shell-symbols"), report.binarySha256);
    if (installed) return installed;
  }
}

export async function prepareShellInstallation(root, parser, adapterSha256, installation, { signal } = {}) {
  if (installation) {
    const { command } = installation;
    return { command, sha256: digest(await readFile(command)) };
  }
  if (parser.sourceCommit !== sourceCommit) return;
  const parent = path.join(homedir(), ".local/share/docs-symbol-tools");
  const declared = parser.command ?? path.join(parent, binaryName);
  if (await matchingBinary(declared, parser.binarySha256)) return;
  const installed = await installedShellParser(parent, parser, adapterSha256);
  if (installed) return installed;

  const recipe = digest(await readFile(new URL(import.meta.url)));
  const identity = keyOf(recipe, adapterSha256, process.platform, process.arch);
  const directory = path.join(parent, "runtime-cache/shell-native", identity);
  const command = path.join(directory, binaryName),
    reportFile = path.join(directory, "build-report.json");
  await mkdir(directory, { recursive: true });
  const release = await acquireCommandInputLock(directory + ".install.lock", { signal });
  let staging;
  try {
    const report = await optional(async () => JSON.parse(await readFile(reportFile)));
    if (report?.identity === identity) {
      const existing = await matchingBinary(command, report.sha256);
      if (existing) return existing;
    }
    const go = await prepareGoSdkInstallation(root, { signal });
    const original = await readFile(path.join(root, adapter));
    if (digest(original) !== adapterSha256) throw Error("Shell adapter changed before compilation");
    staging = await mkdtemp(path.join(directory, "build-"));
    await Promise.all([
      writeFile(path.join(staging, "main.go"), original),
      writeFile(
        path.join(staging, "go.mod"),
        `module docs.shell.native\n\ngo 1.23.4\n\nrequire ${moduleName} ${version}\n`,
      ),
      writeFile(
        path.join(staging, "go.sum"),
        `${moduleName} ${version} ${moduleSum}\n${moduleName} ${version}/go.mod ${goModSum}\n`,
      ),
    ]);
    const env = {
      ...(await downloadEnvironment()),
      GOROOT: go.directory,
      GOENV: "off",
      GOTOOLCHAIN: "local",
      GOWORK: "off",
      GOOS: process.platform,
      GOARCH: process.arch === "x64" ? "amd64" : process.arch,
      GOAMD64: "v1",
      GOARM64: "v8.0",
      GOEXPERIMENT: "",
      CGO_ENABLED: "0",
      GOFLAGS: "-modcacherw",
      GOPROXY: "https://proxy.golang.org",
      GOSUMDB: "sum.golang.org",
      GOPRIVATE: "",
      GONOPROXY: "none",
      GONOSUMDB: "none",
    };
    const options = { cwd: staging, signal, forwardSignals: true };
    const modules = path.join(staging, "modules");
    const { stdout: goCache } = await runCommand(go.command, ["env", "GOMODCACHE"], env, {
      ...options,
      capture: true,
    });
    const moduleDirectory = path.join("cache", "download", moduleName, "@v");
    const suffixes = [".info", ".mod", ".zip", ".ziphash"];
    const cached = await optional(() =>
      Promise.all(
        suffixes.map((suffix) => readFile(path.join(goCache.trim(), moduleDirectory, version + suffix))),
      ),
    );
    // Import only the locked archive into a fresh Go cache. Go verifies the
    // module sums and extracts its own source tree for the isolated build.
    if (cached && digest(cached[2]) === archiveSha256 && cached[3].toString().trim() === moduleSum) {
      const destination = path.join(modules, moduleDirectory);
      await mkdir(destination, { recursive: true });
      await Promise.all(
        suffixes.map((suffix, index) => writeFile(path.join(destination, version + suffix), cached[index])),
      );
    }
    env.GOMODCACHE = modules;
    const { stdout } = await runCommand(
      go.command,
      ["mod", "download", "-json", `${moduleName}@${version}`],
      env,
      {
        ...options,
        capture: true,
      },
    );
    const source = JSON.parse(stdout);
    if (
      source.Origin?.Hash !== sourceCommit ||
      source.Sum !== moduleSum ||
      source.GoModSum !== goModSum ||
      digest(await readFile(source.Zip)) !== archiveSha256
    )
      throw Error("Shell parser sources differ from the pinned Go module");
    const binary = path.join(staging, binaryName);
    await runCommand(
      go.command,
      ["build", "-mod=readonly", "-trimpath", "-buildvcs=false", "-o", binary, "."],
      {
        ...env,
        GOPROXY: "off",
      },
      options,
    );
    const sha256 = digest(await readFile(binary));
    await rename(binary, command);
    await atomicWrite(
      reportFile,
      JSON.stringify({ identity, sha256, adapterSha256, sourceCommit, archiveSha256, sdk: go.source }) + "\n",
    );
    return { command, sha256 };
  } finally {
    try {
      if (staging) await rm(staging, { recursive: true, force: true });
    } finally {
      await release();
    }
  }
}
