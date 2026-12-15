/** Explicit prebuild only. Document compilation never imports or invokes this module. */
import { spawn } from "node:child_process";
import { execFile } from "node:child_process";
import { readFile, realpath, stat, lstat, mkdir, readdir, cp, chmod } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { indexTypeScript, TYPESCRIPT_VERSION } from "../typescript/symbols-typescript.mjs";
import { indexHtml } from "./symbols-html.mjs";
import { indexCss } from "./symbols-css.mjs";
import { indexLess } from "./symbols-less.mjs";
import { indexScss } from "./symbols-scss.mjs";
import { indexVue } from "../typescript/symbols-vue.mjs";
import { indexLspProject } from "../lsp/symbols-lsp-native.mjs";
import { indexOperationalConfig } from "../symbols-operational-config.mjs";
import { indexSystemd } from "./symbols-systemd.mjs";
import { indexBazelrc } from "./symbols-bazelrc.mjs";
import { canonical, digest, keyOf } from "../../storage/content-identity.mjs";
import { atomicWrite, ContentStore } from "../../storage/store.mjs";
import { relativePath } from "../symbols-contract.mjs";
import { goGitTransportEnvironment } from "../go/go-git-transport.mjs";
import { collectGoProjectBuildFiles } from "../go/go-project-build-files.mjs";
import { cachePath } from "../../storage/cache/cache-layout.mjs";
import { isTestSource } from "../symbols-scope.mjs";
import { scopeImplementationFingerprint, semanticScopeBackend } from "../symbols-scope-implementation.mjs";
import { verifyToolchain, toolchainSources, validateToolchainContext } from "../symbols-toolchain.mjs";
import { prepareVueContext } from "../typescript/symbols-vue-context.mjs";
import { frozenCommandOrigin } from "../../command/inputs/command-input-origin.mjs";
import { runCommand } from "../../../platform/process.mjs";
import { runClusterCommand } from "../../publication/delivery/cluster-network.mjs";
import { protocDistribution } from "../../index/cpp/index-protobuf-installation.mjs";
import { acquireCommandInputLock } from "../../command/inputs/command-acquisition-lock.mjs";

const directory = fileURLToPath(new URL("../../", import.meta.url));
const toolRoot = path.join(os.homedir(), ".local/share/docs-symbol-tools");
const execFileAsync = promisify(execFile);
export async function assertFrozenSourceCheckout(repository, revision, base, visited = new Map()) {
  if (visited.has(repository)) {
    if (visited.get(repository) !== revision)
      throw Error(`Python Gitlinks require different revisions of the same checkout: ${repository}`);
    return;
  }
  visited.set(repository, revision);
  const { stdout: head } = await execFileAsync("git", ["-C", repository, "rev-parse", "HEAD"]);
  if (head.trim() !== revision) throw Error(`Python source root revision mismatch: ${repository}`);
  const { stdout: dirty } = await execFileAsync("git", [
    "-C",
    repository,
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=normal",
  ]);
  for (const entry of dirty.split("\0").filter(Boolean)) {
    if (!entry.startsWith(" T "))
      throw Error(`Python source root has uncommitted or untracked content: ${repository}`);
    const nested = entry.slice(3);
    const { stdout: tree } = await execFileAsync("git", [
      "-C",
      repository,
      "ls-tree",
      "-z",
      "HEAD",
      "--",
      nested,
    ]);
    const match = /^160000 commit ([a-f0-9]{40})\t([^\0]+)\0$/.exec(tree);
    if (!match || match[2] !== nested || !(await lstat(path.join(repository, nested))).isSymbolicLink())
      throw Error(`Python source root has a modified source path: ${repository}/${nested}`);
    const child = await realpath(path.join(repository, nested));
    if (!child.startsWith(base + path.sep))
      throw Error(`Python Gitlink points outside the managed cache: ${repository}/${nested}`);
    await assertFrozenSourceCheckout(child, match[1], base, visited);
  }
}
async function pythonSourcePath(configuration) {
  const roots = configuration.sourceRoots ?? [];
  if (!Array.isArray(roots)) throw Error("Python sourceRoots must be an ordered array");
  const projectRoot = path.resolve(directory, "../..");
  // Git object stores remain at the authenticated origin; the declaration and
  // execution code are copied. Do not compare their realpaths to a cache link
  // under the private command snapshot.
  const base = cachePath(
    (await frozenCommandOrigin(projectRoot)) ?? projectRoot,
    "projects",
    "index-resources",
  );
  const paths = [];
  for (const item of roots) {
    if (
      !item ||
      typeof item !== "object" ||
      Array.isArray(item) ||
      Object.keys(item).sort().join() !== "modulePath,path,revision" ||
      !/^[a-f0-9]{40}$/.test(item.revision ?? "")
    )
      throw Error("Python source root needs exact path, modulePath and Git revision");
    relativePath(item.path, "Python source root");
    if (!item.path.startsWith("PROJECTS/index-resources/"))
      throw Error("Python source root must be a managed index resource");
    if (item.modulePath) relativePath(item.modulePath, "Python module path");
    const repository = await realpath(path.join(projectRoot, item.path));
    if (!repository.startsWith(base + path.sep)) throw Error("Python source root escapes the managed cache");
    await assertFrozenSourceCheckout(repository, item.revision, base);
    const source = await realpath(path.join(repository, item.modulePath || ""));
    if (source !== repository && !source.startsWith(repository + path.sep))
      throw Error(`Python module path escapes frozen Git checkout: ${item.path}`);
    if (!(await stat(source)).isDirectory())
      throw Error(`Python module path is not a directory: ${item.path}`);
    paths.push(source);
  }
  return paths.join(path.delimiter);
}
export async function nativeJSON(command, args, input, { env = {}, maxBytes, timeout, signal } = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const grouped = process.platform !== "win32" && (Boolean(signal) || timeout !== undefined);
    const child = spawn(command, args, {
      env: { ...process.env, ...env },
      detached: grouped,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let killTimer;
    const send = (value) => {
      // A compiler driver can exit while descendants still own its stdout pipe.
      // The owned process group must remain cancellable until all pipes close.
      if (child.pid && (grouped || child.exitCode === null)) {
        try {
          grouped ? process.kill(-child.pid, value) : child.kill(value);
        } catch (error) {
          if (error.code !== "ESRCH") failure ??= error;
        }
      }
    };
    const stop = () => {
      if (killTimer) return;
      send("SIGTERM");
      killTimer = setTimeout(() => send("SIGKILL"), 2000);
    };
    const chunks = [];
    let count = 0,
      stderr = "",
      failure;
    const timer =
      timeout === undefined
        ? undefined
        : setTimeout(() => {
            failure ??= Error("native indexer exceeded its time budget");
            stop();
          }, timeout);
    const abort = () => {
      failure ??= signal.reason;
      stop();
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    child.on("error", (error) => {
      failure = error;
    });
    child.stdin.on("error", (error) => {
      failure ??= error;
    });
    child.stderr.on("data", (part) => {
      stderr = (stderr + part).slice(-16384);
    });
    child.stdout.on("data", (part) => {
      count += part.length;
      if (maxBytes !== undefined && count > maxBytes) {
        failure ??= Error("native indexer exceeded its output budget");
        stop();
      } else chunks.push(part);
    });
    child.on("close", (code) => {
      signal?.removeEventListener("abort", abort);
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (failure || code !== 0) {
        reject(failure ?? Error(`native semantic index failed (${code}): ${stderr}`));
        return;
      }
      try {
        const result = JSON.parse(Buffer.concat(chunks, count).toString("utf8"));
        if (result.version !== 1) throw Error("native provider ABI mismatch");
        resolve(result);
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(JSON.stringify(input));
  });
}
export const nativeLanguages = {
  go: ["go"],
  typescript: ["typescript", "javascript"],
  python: ["python"],
  clang: ["c", "cpp", "c/c++"],
  dockerfile: ["dockerfile"],
  starlark: ["starlark"],
  protobuf: ["protobuf"],
  make: ["make"],
  vimscript: ["vimscript"],
  cmake: ["cmake"],
  html: ["html"],
  css: ["css"],
  less: ["less"],
  scss: ["scss"],
  vue: ["vue"],
  rust: ["rust"],
  java: ["java"],
  basedpyright: ["python"],
  "vue-language-server": ["vue", "typescript", "javascript"],
  shell: ["shell"],
  sql: ["sql"],
  "operational-config": ["ats-config", "apt-sources"],
  systemd: ["systemd-unit"],
  bazelrc: ["bazelrc"],
};
/** Native tools may consult a mutable host toolchain, but no external source
 * may enter a success receipt unless its exact bytes and provenance are part
 * of the project request key. Snapshot dependencyBlobs need no second entry. */
export function validateExternalFiles(files, snapshot, configuration, backend) {
  const declared = configuration.externalFiles ?? {};
  if (!declared || typeof declared !== "object" || Array.isArray(declared))
    throw Error(`${backend}: externalFiles must be an exact source map`);
  for (const [name, item] of Object.entries(declared)) {
    relativePath(name, "external source");
    if (
      !name.startsWith("@dependencies/") ||
      !item ||
      typeof item !== "object" ||
      Array.isArray(item) ||
      Object.keys(item).some((key) => !["hash", "origin", "reason"].includes(key)) ||
      !/^[a-f0-9]{64}$/.test(item.hash ?? "") ||
      typeof item.origin !== "string" ||
      !/^https:\/\/[^\s]+$/u.test(item.origin) ||
      typeof item.reason !== "string" ||
      !item.reason.trim()
    )
      throw Error(`${backend}: invalid frozen external source declaration: ${name}`);
  }
  for (const [name, file] of Object.entries(files)) {
    if (Object.hasOwn(snapshot.files, name)) continue;
    const protocId = {
      "libprotoc 3.6.1": "protoc-3.6.1",
      "libprotoc 3.19.6": "protoc-3.19.6",
      "libprotoc 3.21.7": "protoc-21.7",
    }[configuration.protoc?.version];
    if (protocId && name.startsWith(`@toolchain/${protocId}/`) && backend === "protobuf") {
      const source = name.slice(`@toolchain/${protocId}/`.length);
      if (configuration.toolchainImports?.[source] === file.hash) continue;
      throw Error(`${backend}: changed or undeclared toolchain source: ${name}`);
    }
    if (!name.startsWith("@dependencies/") || declared[name]?.hash !== file.hash)
      throw Error(`${backend}: undeclared or changed external semantic source: ${name}`);
  }
  for (const name of Object.keys(declared))
    if (!Object.hasOwn(files, name)) throw Error(`${backend}: unused external semantic source: ${name}`);
}
export async function externalDeclarations(
  configuration,
  snapshot,
  backend,
  assetRoot = path.resolve(directory, "../.."),
) {
  if (configuration.externalManifest === undefined) return configuration.externalFiles ?? {};
  if (configuration.externalFiles !== undefined)
    throw Error(`${backend}: use one external source declaration mode`);
  const item = configuration.externalManifest;
  if (
    !item ||
    typeof item !== "object" ||
    Array.isArray(item) ||
    Object.keys(item).sort().join() !== "path,sha256" ||
    !/^[a-f0-9]{64}$/.test(item.sha256 ?? "")
  )
    throw Error(`${backend}: invalid external source manifest declaration`);
  relativePath(item.path, "external source manifest");
  if (!item.path.startsWith("assets/symbol-dependencies/") || !item.path.endsWith(".json"))
    throw Error(`${backend}: external source manifest must be a versioned asset`);
  const bytes = await readFile(path.resolve(assetRoot, item.path));
  if (digest(bytes) !== item.sha256) throw Error(`${backend}: external source manifest digest mismatch`);
  const manifest = JSON.parse(bytes);
  let sameSnapshot = manifest.snapshot === snapshot.digest;
  if (!sameSnapshot && /^[a-f0-9]{64}$/.test(manifest.snapshot ?? "")) {
    // A collector ABI can change only the snapshot cache key. Compare the
    // pinned historical object, not merely the revision or source filenames.
    // Missing objects, changed bytes/roles and new dependencies still fail.
    const oldBytes = await new ContentStore(cachePath(assetRoot, "symbols")).get(manifest.snapshot);
    if (oldBytes && snapshot.project && snapshot.files) {
      const omitCacheIdentity = ({ key: _key, digest: _digest, reused: _reused, ...inputs }) => inputs;
      sameSnapshot =
        canonical(omitCacheIdentity(JSON.parse(oldBytes))) === canonical(omitCacheIdentity(snapshot));
    }
  }
  if (
    manifest.schema !== 1 ||
    manifest.kind !== `${backend}-external-source-audit-not-a-project-receipt` ||
    !sameSnapshot ||
    manifest.revision !== snapshot.repositories?.[0]?.revision ||
    !manifest.externalFiles ||
    typeof manifest.externalFiles !== "object" ||
    Array.isArray(manifest.externalFiles)
  )
    throw Error(`${backend}: incompatible external source audit asset`);
  return manifest.externalFiles;
}
async function materializeGoModuleFiles(workspace, assetDigest, mod, sum) {
  const directory = path.join(path.dirname(path.dirname(workspace)), "go-modfiles", assetDigest);
  const modfile = path.join(directory, "go.mod"),
    sumfile = path.join(directory, "go.sum");
  const release = await acquireCommandInputLock(path.join(directory, ".prepare.lock"));
  try {
    // A semantic capture seals both files' identities, including their inodes.
    for (const [file, input] of [
      [modfile, mod],
      [sumfile, sum],
    ]) {
      const bytes = typeof input === "string" ? Buffer.from(input) : input;
      const previous = await readFile(file).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!previous?.equals(bytes)) await atomicWrite(file, bytes);
    }
    return { modfile, sumfile };
  } finally {
    await release();
  }
}

/** Missing historical go.sum is resolved only through an explicit, immutable external lock. */
export async function materializeGoModuleLock(
  workspace,
  snapshot,
  configuration,
  assetRoot = path.resolve(directory, "../.."),
  { omit = () => false } = {},
) {
  if (configuration.moduleLock === undefined) return null;
  const item = configuration.moduleLock;
  if (
    !item ||
    typeof item !== "object" ||
    Array.isArray(item) ||
    Object.keys(item).sort().join() !== "path,sha256" ||
    !/^[a-f0-9]{64}$/.test(item.sha256 ?? "")
  )
    throw Error("invalid frozen Go module lock declaration");
  relativePath(item.path, "Go module lock asset");
  if (!item.path.startsWith("assets/symbol-dependencies/") || !item.path.endsWith(".json"))
    throw Error("Go module lock must be a versioned asset");
  const asset = path.resolve(assetRoot, item.path);
  const bytes = await readFile(asset);
  if (digest(bytes) !== item.sha256) throw Error("Go module lock asset digest mismatch");
  const lock = JSON.parse(bytes);
  const module = configuration.module ?? ".";
  if (module !== ".") relativePath(module, "Go module path");
  if (
    lock.schema !== 1 ||
    lock.kind !== "go-module-lock-not-historical-source" ||
    lock.snapshot !== snapshot.digest ||
    lock.project !== snapshot.project ||
    lock.revision !== snapshot.revision ||
    lock.module !== module ||
    !/^[a-f0-9]{64}$/.test(lock.goModSha256 ?? "") ||
    !/^[a-f0-9]{64}$/.test(lock.goSumSha256 ?? "") ||
    typeof lock.goSum !== "string" ||
    digest(lock.goSum) !== lock.goSumSha256 ||
    !lock.reason ||
    typeof lock.reason !== "string"
  )
    throw Error("Go module lock does not match the frozen project and module");
  const sourceName = module === "." ? "go.mod" : `${module}/go.mod`;
  const source = snapshot.files[sourceName];
  if (!source || source.hash !== lock.goModSha256)
    throw Error("Go module lock does not match the historical go.mod");
  const modBytes = await readFile(path.join(workspace, sourceName));
  if (digest(modBytes) !== lock.goModSha256)
    throw Error("Go module lock source differs from the materialized snapshot");
  const localSources = [];
  if (modBytes.includes(Buffer.from("replace"))) {
    const go = path.join(configuration.environment?.GOROOT ?? path.join(toolRoot, "go1.23.4"), "bin/go");
    const { stdout } = await execFileAsync(go, ["mod", "edit", "-json"], {
      cwd: path.join(workspace, module),
      env: {
        ...process.env,
        GOROOT: path.dirname(path.dirname(go)),
        GOWORK: "off",
        GOTOOLCHAIN: "local",
        GOFLAGS: "",
      },
    });
    const replacements = JSON.parse(stdout).Replace ?? [];
    for (const replacement of replacements) {
      if (replacement.New.Version) continue;
      const relative = replacement.New.Path;
      if (typeof relative !== "string" || !relative.startsWith("."))
        throw Error(`Go module lock has an unaudited local replacement: ${relative}`);
      const sourceDirectory = await realpath(path.resolve(workspace, module, relative));
      if (!sourceDirectory.startsWith(workspace + path.sep) || !(await stat(sourceDirectory)).isDirectory())
        throw Error(`Go module lock local replacement escapes the frozen project: ${relative}`);
      const sourcePrefix = path.relative(workspace, sourceDirectory).split(path.sep).join("/") + "/";
      // A derived workspace (LSP analysis omits tests) holds only the files it
      // materialized; compare against exactly those snapshot entries.
      const expected = Object.entries(snapshot.files).filter(
        ([name, file]) => name.startsWith(sourcePrefix) && !omit(name, file),
      );
      if (!expected.some(([name]) => name === `${sourcePrefix}go.mod`))
        throw Error(`Go module lock local replacement has no frozen go.mod: ${relative}`);
      const expectedNames = expected.map(([name]) => name.slice(sourcePrefix.length)).sort();
      const verifySource = async () => {
        const actual = [];
        async function list(directory, prefix = "") {
          for (const entry of await readdir(directory, { withFileTypes: true })) {
            const name = `${prefix}${entry.name}`;
            if (entry.isDirectory()) await list(path.join(directory, entry.name), `${name}/`);
            else if (entry.isFile()) actual.push(name);
            else throw Error(`Go module lock has an unsupported local source: ${name}`);
          }
        }
        await list(sourceDirectory);
        if (JSON.stringify(actual.sort()) !== JSON.stringify(expectedNames)) {
          const present = new Set(actual);
          throw Error(
            expectedNames.some((name) => !present.has(name))
              ? `Go module lock local replacement lacks snapshot files: ${relative}`
              : `Go module lock local replacement contains non-snapshot files: ${relative}`,
          );
        }
        for (const [name, file] of expected) {
          const sourceFile = path.join(sourceDirectory, name.slice(sourcePrefix.length));
          if (digest(await readFile(sourceFile)) !== file.hash)
            throw Error(`Go module lock changed local source: ${name}`);
        }
      };
      await verifySource();
      localSources.push(verifySource);
    }
  }
  const { modfile, sumfile } = await materializeGoModuleFiles(workspace, item.sha256, modBytes, lock.goSum);
  const verify = async () => {
    if (
      digest(await readFile(modfile)) !== lock.goModSha256 ||
      digest(await readFile(sumfile)) !== lock.goSumSha256 ||
      digest(await readFile(asset)) !== item.sha256 ||
      (await Promise.all(localSources.map(async (verifySource) => verifySource()))).includes(false)
    )
      throw Error("frozen Go module lock changed during semantic indexing");
  };
  return { modfile, verify };
}

async function prepareOfflineGoModules(workspace, configuration, lock, signal) {
  const settings = configuration.settings?.gopls ?? {};
  const environment = { ...process.env, ...configuration.environment, ...settings.env };
  if (environment.GOPROXY !== "off" || !configuration.moduleLock) return;
  const module = configuration.module ?? ".";
  const go = path.join(environment.GOROOT ?? path.join(toolRoot, "go1.23.4"), "bin/go");
  const args = ["list", "-deps", ...(settings.buildFlags ?? []), "./..."];
  const options = { cwd: path.join(workspace, module), capture: true, signal, forwardSignals: true };
  try {
    await runCommand(go, args, environment, options);
  } catch (error) {
    if (!error.commandOutput?.includes("module lookup disabled by GOPROXY=off")) throw error;
    const configuredProxy = process.env.GOPROXY;
    const proxy = configuredProxy && configuredProxy !== "off" ? configuredProxy : "https://goproxy.cn";
    await runClusterCommand(
      proxy.split(/[,|]/u),
      go,
      args,
      {
        ...environment,
        ...goGitTransportEnvironment(environment),
        GOPROXY: proxy,
      },
      options,
    );
  }
  await lock.verify();
}
/** Canonicalize a malformed pseudo-version only when both names identify the same commit and go.mod checksum. */
export async function materializeGoPseudoVersionOverride(
  workspace,
  snapshot,
  configuration,
  assetRoot = path.resolve(directory, "../.."),
) {
  if (configuration.goPseudoVersionOverride === undefined) return null;
  if (configuration.moduleLock !== undefined)
    throw Error("Go module lock and pseudo-version override cannot share a modfile");
  const item = configuration.goPseudoVersionOverride;
  if (
    !item ||
    typeof item !== "object" ||
    Array.isArray(item) ||
    Object.keys(item).sort().join() !== "path,sha256" ||
    !/^[a-f0-9]{64}$/.test(item.sha256 ?? "")
  )
    throw Error("invalid frozen Go pseudo-version override declaration");
  relativePath(item.path, "Go pseudo-version override asset");
  if (!item.path.startsWith("assets/symbol-dependencies/") || !item.path.endsWith(".json"))
    throw Error("Go pseudo-version override must be a versioned asset");
  const assetPath = path.resolve(assetRoot, item.path);
  const bytes = await readFile(assetPath);
  if (digest(bytes) !== item.sha256) throw Error("Go pseudo-version override asset digest mismatch");
  const lock = JSON.parse(bytes);
  const module = configuration.module ?? ".";
  if (module !== ".") relativePath(module, "Go module path");
  const modName = module === "." ? "go.mod" : `${module}/go.mod`;
  const sumName = module === "." ? "go.sum" : `${module}/go.sum`;
  const pseudoVersion = /^v0\.0\.0-\d{14}-([a-f0-9]{12})$/;
  const originalCommit = pseudoVersion.exec(lock.originalVersion ?? "")?.[1];
  const canonicalCommit = pseudoVersion.exec(lock.canonicalVersion ?? "")?.[1];
  if (
    lock.schema !== 1 ||
    lock.kind !== "go-pseudo-version-canonicalization-not-historical-source" ||
    lock.snapshot !== snapshot.digest ||
    lock.project !== snapshot.project ||
    lock.revision !== snapshot.revision ||
    lock.module !== module ||
    lock.importPath !== "golang.org/x/oauth2" ||
    !originalCommit ||
    originalCommit !== canonicalCommit ||
    !/^[a-f0-9]{64}$/.test(lock.sourceGoModSha256 ?? "") ||
    !/^[a-f0-9]{64}$/.test(lock.sourceGoSumSha256 ?? "") ||
    !/^[a-f0-9]{64}$/.test(lock.derivedGoModSha256 ?? "") ||
    !/^h1:[A-Za-z0-9+/]{43}=$/.test(lock.sharedGoModChecksum ?? "") ||
    typeof lock.reason !== "string" ||
    !lock.reason.trim() ||
    snapshot.files[modName]?.hash !== lock.sourceGoModSha256 ||
    snapshot.files[sumName]?.hash !== lock.sourceGoSumSha256
  )
    throw Error("Go pseudo-version override does not match frozen historical module inputs");
  const original = await readFile(path.join(workspace, modName));
  const sum = await readFile(path.join(workspace, sumName));
  if (digest(original) !== lock.sourceGoModSha256 || digest(sum) !== lock.sourceGoSumSha256)
    throw Error("Go pseudo-version override source differs from frozen snapshot");
  const checksums = new Set(sum.toString("utf8").split("\n"));
  for (const version of [lock.originalVersion, lock.canonicalVersion]) {
    const line = `${lock.importPath} ${version}/go.mod ${lock.sharedGoModChecksum}`;
    if (!checksums.has(line))
      throw Error(`Go pseudo-version override lacks matching historical checksum: ${version}`);
  }
  const suffix = `\nreplace ${lock.importPath} ${lock.originalVersion} => ${lock.importPath} ${lock.canonicalVersion}\n`;
  const derived = Buffer.concat([original, Buffer.from(suffix)]);
  if (digest(derived) !== lock.derivedGoModSha256)
    throw Error("Go pseudo-version override derived go.mod digest mismatch");
  const { modfile, sumfile } = await materializeGoModuleFiles(workspace, item.sha256, derived, sum);
  const verify = async () => {
    if (
      digest(await readFile(modfile)) !== lock.derivedGoModSha256 ||
      digest(await readFile(sumfile)) !== lock.sourceGoSumSha256 ||
      digest(await readFile(assetPath)) !== item.sha256
    )
      throw Error("frozen Go pseudo-version override changed during semantic indexing");
  };
  return { modfile, verify };
}
export function lspBuildIdentity(snapshot, configuration) {
  const { sourceInputs: _sourceInputs, ...server } = configuration.server ?? {};
  void _sourceInputs;
  // Ownership, delivery budgets and adapter implementation do not alter a
  // compiler workspace. The raw-query ABI independently versions responses.
  return keyOf(
    ["vue-language-server", "java"].includes(configuration.backend)
      ? "isolated-production-lsp-build-context/4"
      : "isolated-production-lsp-build-context/3",
    snapshot.digest,
    configuration.backend,
    server,
    configuration.environment,
    configuration.settings,
    configuration.initializationOptions,
    configuration.module,
    configuration.moduleLock,
    configuration.goPseudoVersionOverride,
    ...(configuration.frozenGoModule ? [configuration.frozenGoModule] : []),
    configuration.buildFlags,
  );
}
export function nativeSourceNames(snapshot, backend) {
  if (!Object.hasOwn(nativeLanguages, backend)) throw Error(`no verified semantic adapter for ${backend}`);
  return Object.entries(snapshot.files)
    .filter(
      ([name, file]) =>
        !isTestSource(name, file) &&
        file.role !== "dependency" &&
        nativeLanguages[backend].includes(file.language),
    )
    .map(([name]) => name)
    .sort();
}
/** Internal adapter code can advance with the frozen docs compiler. This is
 * not permission to change server binaries, dependencies or project settings. */
export function admitInternalAdapter(expected, actual, refresh = false, label = "semantic") {
  if (!/^[a-f0-9]{64}$/u.test(expected ?? "") || !/^[a-f0-9]{64}$/u.test(actual ?? ""))
    throw Error(`${label}: missing frozen adapter digest`);
  if (expected === actual) return null;
  if (!refresh) throw Error(`${label}: LSP adapter differs from frozen configuration`);
  return { declared: expected, actual, reason: "frozen-compiler-adapter-refresh" };
}
export async function runNativeProvider(workspace, snapshot, configuration, overrides = {}) {
  const backend = configuration.backend;
  const runProvider = (command, args, input, options) =>
    nativeJSON(command, args, input, { signal: configuration.signal, ...options });
  const scopedBackend = semanticScopeBackend(configuration);
  const scopedImplementation =
    ["typescript", "rust", "java", "basedpyright", "vue-language-server"].includes(backend) ||
    (backend === "go" && configuration.protocol === "lsp")
      ? await scopeImplementationFingerprint(scopedBackend)
      : null;
  const names = nativeSourceNames(snapshot, backend);
  if (!names.length) throw Error(`provider ${backend} has no matching frozen sources`);
  const externalFiles = await externalDeclarations(configuration, snapshot, backend);
  const runtimeFiles = {};
  let adapterRefresh;
  const runLsp = async (language) => {
    const adapter = path.join(directory, "symbols/lsp/symbols-lsp-native.mjs"),
      adapterDigest = digest(await readFile(adapter));
    adapterRefresh = admitInternalAdapter(
      configuration.adapterSha256,
      adapterDigest,
      overrides.refreshAdapter === true,
      backend,
    );
    const sourceAsset = configuration.server?.sourceAsset;
    if (
      !sourceAsset ||
      typeof sourceAsset.path !== "string" ||
      !sourceAsset.path.startsWith("assets/symbol-dependencies/") ||
      !/^[a-f0-9]{64}$/u.test(sourceAsset.sha256 ?? "")
    )
      throw Error(`${backend}: LSP server requires a versioned source asset`);
    const sourceBytes = await readFile(path.resolve(directory, "../..", sourceAsset.path));
    if (digest(sourceBytes) !== sourceAsset.sha256)
      throw Error(`${backend}: LSP server source asset changed`);
    const source = JSON.parse(sourceBytes);
    if (
      source.schema !== 1 ||
      source.kind !== "frozen-language-server-toolchain" ||
      source.version !== configuration.server.version ||
      source.binarySha256 !== configuration.server.sha256
    )
      throw Error(`${backend}: LSP server source asset does not match the configured binary`);
    validateToolchainContext(source, snapshot, configuration);
    if (configuration.requireRuntimeInventory) {
      try {
        await verifyToolchain(source);
      } catch (error) {
        if (backend !== "basedpyright") throw error;
        const changedRoot = ["ENOENT", "ENOTDIR"].includes(error.code) ? error.path : error.runtimeRoot;
        if (!changedRoot) throw error;
        const { restoreFrozenPythonRuntime } =
          await import("../../index/python/index-python-installation.mjs");
        if (
          !(await restoreFrozenPythonRuntime(path.resolve(directory, "../.."), source, changedRoot, {
            signal: configuration.signal,
          }))
        )
          throw error;
        await verifyToolchain(source);
      }
    }
    // Frozen execution trees each have a private cache link. Resolve the owned
    // immutable source workspace once so a new code snapshot does not create a
    // different analysis-directory address for the same compilation inputs.
    workspace = await realpath(workspace);
    let server = configuration.server,
      analysisWorkspace = workspace,
      lspConfiguration = configuration;
    let goModuleLock,
      vueContext,
      projectBuildFiles = source.context?.projectBuildFiles;
    const state = path.join(
      path.dirname(path.dirname(workspace)),
      "lsp-state",
      lspBuildIdentity(snapshot, configuration),
    );
    if (language === "python") {
      const settings = configuration.settings ?? configuration.initializationOptions?.settings ?? {};
      const interpreter = settings.python?.pythonPath;
      if (interpreter) {
        // Basedpyright probes versions with -I, which ignores PYTHON* env.
        // Exec the same interpreter with -B so sys.executable, prefixes and
        // search paths stay intact while the frozen runtime remains readonly.
        const launcher = path.join(state, "python-readonly");
        const bytes = `#!/bin/sh\nexec '${interpreter.replaceAll("'", "'\\''")}' -B "$@"\n`;
        await atomicWrite(launcher, bytes);
        await chmod(launcher, 0o755);
        const pythonSettings = {
          ...settings,
          python: { ...settings.python, pythonPath: launcher },
        };
        lspConfiguration = {
          ...configuration,
          settings: pythonSettings,
          ...(configuration.initializationOptions?.settings
            ? {
                initializationOptions: {
                  ...configuration.initializationOptions,
                  settings: pythonSettings,
                },
              }
            : {}),
          derivedCriticalInputs: [...(configuration.derivedCriticalInputs ?? []), [launcher, digest(bytes)]],
        };
      }
    }
    if (["java", "rust", "go", "vue"].includes(language)) {
      // Build metadata belongs to a derived analysis workspace, never to the
      // byte-audited snapshot (JDT .classpath; Cargo target/ and lock updates).
      analysisWorkspace = path.join(state, "workspace");
      for (const [name, file] of Object.entries(snapshot.files)) {
        if (isTestSource(name, file)) continue;
        const destination = path.resolve(analysisWorkspace, name);
        if (!destination.startsWith(analysisWorkspace + path.sep))
          throw Error("LSP analysis source escaped workspace");
        const existing = await readFile(destination).catch((error) => {
          if (error.code !== "ENOENT") throw error;
          return null;
        });
        if (existing && digest(existing) !== file.hash) throw Error(`LSP analysis source changed: ${name}`);
        if (!existing) {
          await mkdir(path.dirname(destination), { recursive: true });
          await cp(path.join(workspace, name), destination, { errorOnExist: true, force: false });
        }
      }
    }
    if (language === "vue") {
      vueContext = await prepareVueContext({
        workspace: analysisWorkspace,
        state,
        snapshot,
        configuration,
        manifest: source,
      });
      lspConfiguration = { ...configuration, derivedCriticalInputs: vueContext.critical };
    }
    if (server.configurationDirectory) {
      const sourceDirectory = await realpath(server.configurationDirectory);
      if (!source.roots?.some((entry) => sourceDirectory.startsWith(entry.root + path.sep)))
        throw Error("language server configuration is outside frozen runtime inventory");
      await mkdir(state, { recursive: true });
      const configured = path.join(state, "configuration");
      if (!(await lstat(configured).catch(() => null)))
        await cp(sourceDirectory, configured, { recursive: true, errorOnExist: true, force: false });
      server = {
        ...server,
        args: server.args.map((arg) =>
          arg.replaceAll("{lspConfiguration}", configured).replaceAll("{lspData}", path.join(state, "data")),
        ),
      };
    }
    if (language === "go") {
      const settings = configuration.settings ?? configuration.initializationOptions?.settings ?? {};
      const flags = configuration.buildFlags ?? settings.gopls?.buildFlags ?? [];
      const environments = [configuration.environment, settings.gopls?.env].filter(Boolean);
      if (
        !Array.isArray(flags) ||
        flags.some((flag) => typeof flag !== "string") ||
        flags.some((flag) => /^-overlay|^-mod(?:=|file|$)/u.test(flag)) ||
        environments.some((env) => env.GOFLAGS && env.GOFLAGS !== "-mod=readonly")
      )
        throw Error("Go LSP module inputs must be readonly; configure semantic tags with buildFlags");
      if (environments.some((env) => env.GOWORK && env.GOWORK !== "off"))
        throw Error("external Go workspaces are not part of the frozen snapshot contract");
      goModuleLock =
        (await materializeGoModuleLock(analysisWorkspace, snapshot, configuration, undefined, {
          omit: isTestSource,
        })) ?? (await materializeGoPseudoVersionOverride(analysisWorkspace, snapshot, configuration));
      lspConfiguration = structuredClone(configuration);
      lspConfiguration.environment = {
        ...configuration.environment,
        GOWORK: "off",
        GOTOOLCHAIN: "local",
        GOFLAGS: `-mod=readonly${goModuleLock ? ` -modfile=${goModuleLock.modfile}` : ""}`,
      };
      lspConfiguration.settings = {
        ...settings,
        gopls: {
          ...settings.gopls,
          buildFlags: flags,
          env: {
            ...settings.gopls?.env,
            GOWORK: "off",
            GOTOOLCHAIN: "local",
            GOFLAGS: lspConfiguration.environment.GOFLAGS,
          },
        },
      };
      if (goModuleLock)
        await prepareOfflineGoModules(
          analysisWorkspace,
          lspConfiguration,
          goModuleLock,
          configuration.signal,
        );
      if (configuration.frozenGoModule) {
        projectBuildFiles = await collectGoProjectBuildFiles(
          analysisWorkspace,
          snapshot,
          lspConfiguration,
          configuration.signal,
        );
        lspConfiguration.environment.GOPROXY = "off";
        lspConfiguration.settings.gopls.env.GOPROXY = "off";
      }
    }
    if (language === "java" && server.mavenRepository) {
      const repository = await realpath(server.mavenRepository);
      if (!source.roots?.some((entry) => repository.startsWith(entry.root + path.sep)))
        throw Error("Maven repository is outside frozen inventory");
      const derived = path.join(state, "maven-repository");
      if (!(await lstat(derived).catch(() => null)))
        await cp(repository, derived, { recursive: true, errorOnExist: true, force: false });
      const settingsFile = path.join(state, "maven-settings.xml");
      const escaped = derived.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
      await atomicWrite(
        settingsFile,
        `<settings xmlns="http://maven.apache.org/SETTINGS/1.0.0"><offline>true</offline><localRepository>${escaped}</localRepository></settings>\n`,
      );
      lspConfiguration = structuredClone(configuration);
      lspConfiguration.initializationOptions.settings.java.configuration.maven.userSettings = settingsFile;
    }
    const inputs = toolchainSources(source, configuration.server.sourceInputs);
    if (vueContext) {
      Object.assign(inputs.files, vueContext.inputs.files);
      Object.assign(inputs.externalLocations, vueContext.inputs.externalLocations);
      inputs.owners.push(...vueContext.inputs.owners);
      inputs.directDependencies.push(...vueContext.inputs.directDependencies);
    }
    for (const [name, file] of Object.entries(inputs.files))
      if (snapshot.files[name] && snapshot.files[name].hash !== file.hash)
        throw Error(`toolchain source conflicts with frozen project: ${name}`);
    const scopedSnapshot = {
      ...snapshot,
      files: { ...snapshot.files, ...inputs.files },
      // Snapshot header aliases describe the C++ installation used by clangd.
      // These readers consume their materialized snapshot copies instead.
      // Only this language server's attested toolchain sources remain external;
      // never require an unrelated, historical host installation to exist.
      externalLocations: { ...inputs.externalLocations },
    };
    const indexed = await indexLspProject(
      analysisWorkspace,
      names,
      {
        ...lspConfiguration,
        server,
        language,
        // Already authenticated above. Physical locators are kept separately
        // from the semantic byte inventory by the position cache.
        ...(["go", "python"].includes(language) ? { rawToolchain: source } : {}),
        projectBuildFiles,
        queryCacheDirectory: path.dirname(path.dirname(workspace)),
        scope: {
          ...configuration.scope,
          owners: [...(configuration.scope?.owners ?? []), ...inputs.owners],
          directDependencies: [
            ...(configuration.scope?.directDependencies ?? []),
            ...inputs.directDependencies,
          ],
        },
      },
      scopedSnapshot,
    );
    indexed.queriedDependencies = indexed.compiled.filter((name) => !Object.hasOwn(snapshot.files, name));
    if (vueContext) {
      await vueContext.verify();
      indexed.buildContext = vueContext.provenance;
    }
    if (goModuleLock) await goModuleLock.verify();
    indexed.compiled = indexed.compiled.filter((name) => Object.hasOwn(snapshot.files, name));
    for (const name of Object.keys(indexed.files))
      if (inputs.files[name] && !snapshot.files[name])
        runtimeFiles[name] = {
          hash: inputs.files[name].hash,
          origin: inputs.files[name].origin.url ?? source.sources[0].url,
          reason: `frozen ${source.version} language runtime source; owner ${inputs.files[name].origin.owner}`,
        };
    if (configuration.requireRuntimeInventory) await verifyToolchain(source);
    if (analysisWorkspace !== workspace)
      for (const [name, file] of Object.entries(snapshot.files))
        if (
          !isTestSource(name, file) &&
          digest(await readFile(path.join(analysisWorkspace, name))) !== file.hash
        )
          throw Error(`LSP analysis modified frozen source: ${name}`);
    if (digest(await readFile(adapter)) !== adapterDigest)
      throw Error(`${backend}: LSP adapter changed during prebuild`);
    indexed.toolDigest = digest(`${adapterDigest}:${indexed.toolDigest}`);
    return indexed;
  };
  let result;
  if (backend === "typescript") {
    const adapter = path.join(directory, "symbols/typescript/symbols-typescript.mjs"),
      adapterDigest = digest(await readFile(adapter));
    adapterRefresh = admitInternalAdapter(
      configuration.adapterSha256,
      adapterDigest,
      overrides.refreshAdapter === true,
      "typescript",
    );
    if (configuration.toolVersion !== TYPESCRIPT_VERSION)
      throw Error("TypeScript compiler version differs from frozen configuration");
    let toolchain;
    if (configuration.toolchainAsset) {
      const asset = configuration.toolchainAsset;
      relativePath(asset.path, "TypeScript toolchain asset");
      if (!asset.path.startsWith("assets/symbol-dependencies/"))
        throw Error("TypeScript toolchain must be a versioned asset");
      const bytes = await readFile(path.resolve(directory, "../..", asset.path));
      if (digest(bytes) !== asset.sha256) throw Error("TypeScript toolchain inventory changed");
      toolchain = JSON.parse(bytes);
      if (toolchain.version !== TYPESCRIPT_VERSION) throw Error("TypeScript toolchain version mismatch");
      await verifyToolchain(toolchain);
    } else if (configuration.requireRuntimeInventory)
      throw Error("TypeScript requires a frozen runtime inventory");
    const entryFiles = configuration.entryFiles;
    if (
      entryFiles !== undefined &&
      (!Array.isArray(entryFiles) ||
        !entryFiles.length ||
        new Set(entryFiles).size !== entryFiles.length ||
        entryFiles.some((name) => !names.includes(name)))
    )
      throw Error("TypeScript entryFiles must name unique frozen production sources");
    let packageInputs;
    if (configuration.packageLock) {
      const name = configuration.packageLock;
      relativePath(name, "TypeScript package lock");
      const origin = await frozenCommandOrigin(path.resolve(directory, "../.."));
      const modules = await realpath(
        origin ? path.join(origin, "srcs/node_modules") : path.resolve(directory, "../node_modules"),
      );
      const manifest = await readFile(path.resolve(workspace, name));
      if (digest(manifest) !== snapshot.files[name]?.hash)
        throw Error("TypeScript package lock differs from the frozen source revision");
      packageInputs = { name, modules, packages: JSON.parse(manifest).packages };
    }
    result = await indexTypeScript(
      workspace,
      configuration.entryLanguage
        ? names.filter((name) => snapshot.files[name].language === configuration.entryLanguage)
        : names,
      {
        ...(configuration.configFile ? { configFile: configuration.configFile } : {}),
        ...(configuration.options ?? {}),
        externalProject: configuration.externalProject,
        entryFiles,
        packageInputs,
        requestTimeoutMs: configuration.requestTimeoutMs,
        scope: configuration.scope,
        cache: path.dirname(path.dirname(workspace)),
      },
      snapshot,
    );
    if (digest(await readFile(adapter)) !== adapterDigest)
      throw Error("TypeScript adapter changed during prebuild");
    if (toolchain) {
      await verifyToolchain(toolchain);
      for (const [name, file] of Object.entries(result.files))
        if (!snapshot.files[name] && file.origin?.kind === "typescript-standard-library") {
          if (
            !toolchain.roots.some((root) =>
              root.files.some(
                (entry) => entry.sha256 === file.hash && path.basename(entry.path) === path.basename(name),
              ),
            )
          )
            throw Error(`TypeScript library source is absent from frozen toolchain: ${name}`);
          runtimeFiles[name] = {
            hash: file.hash,
            origin: toolchain.sources[0].url,
            reason: `TypeScript ${TYPESCRIPT_VERSION} compiler-attested standard library`,
          };
        }
    }
    result.toolDigest = keyOf(adapterDigest, result.toolDigest, toolchain ? keyOf(toolchain) : null);
  } else if (["rust", "java", "basedpyright", "vue-language-server"].includes(backend))
    result = await runLsp({ basedpyright: "python", "vue-language-server": "vue" }[backend] ?? backend);
  else if (backend === "html") {
    const script = path.join(directory, "symbols/providers/symbols-html.mjs");
    const toolDigest = digest(await readFile(script));
    if (toolDigest !== configuration.adapterSha256)
      throw Error("HTML adapter differs from frozen configuration");
    result = await indexHtml(workspace, names, configuration);
    if (digest(await readFile(script)) !== toolDigest) throw Error("HTML adapter changed during prebuild");
    result.toolDigest = toolDigest;
  } else if (backend === "css") {
    const script = path.join(directory, "symbols/providers/symbols-css.mjs");
    const toolDigest = digest(await readFile(script));
    if (toolDigest !== configuration.adapterSha256)
      throw Error("CSS adapter differs from frozen configuration");
    result = await indexCss(workspace, names, configuration);
    if (digest(await readFile(script)) !== toolDigest) throw Error("CSS adapter changed during prebuild");
    result.toolDigest = toolDigest;
  } else if (backend === "less") {
    const script = path.join(directory, "symbols/providers/symbols-less.mjs");
    const toolDigest = digest(await readFile(script));
    if (toolDigest !== configuration.adapterSha256)
      throw Error("Less adapter differs from frozen configuration");
    result = await indexLess(workspace, names, configuration);
    if (digest(await readFile(script)) !== toolDigest) throw Error("Less adapter changed during prebuild");
    result.toolDigest = toolDigest;
  } else if (backend === "scss") {
    const script = path.join(directory, "symbols/providers/symbols-scss.mjs");
    const toolDigest = digest(await readFile(script));
    if (toolDigest !== configuration.adapterSha256)
      throw Error("SCSS adapter differs from frozen configuration");
    result = await indexScss(workspace, names, configuration, snapshot);
    if (digest(await readFile(script)) !== toolDigest) throw Error("SCSS adapter changed during prebuild");
    result.toolDigest = toolDigest;
  } else if (backend === "vue") {
    const script = path.join(directory, "symbols/typescript/symbols-vue.mjs");
    const toolDigest = digest(await readFile(script));
    if (toolDigest !== configuration.adapterSha256)
      throw Error("Vue adapter differs from frozen configuration");
    result = await indexVue(workspace, names, configuration, snapshot);
    if (digest(await readFile(script)) !== toolDigest) throw Error("Vue adapter changed during prebuild");
    result.toolDigest = toolDigest;
  } else if (backend === "shell") {
    if (
      configuration.parser?.sourceCommit !== "392da98b03853d889822bc2f62d61f4f92f37fa4" ||
      !/^[a-f0-9]{64}$/.test(configuration.parser?.binarySha256 ?? "") ||
      !/^[a-f0-9]{64}$/.test(configuration.parser?.guidesSha256 ?? "") ||
      !/^[a-f0-9]{64}$/.test(configuration.adapterSha256 ?? "")
    )
      throw Error("Shell requires frozen parser source, binary, adapter and guide digests");
    const script = path.join(directory, "providers/shell_native.go");
    const binary =
      overrides.shellBinary ?? configuration.parser.command ?? path.join(toolRoot, "shell-symbols-v3.10.0");
    const guides = path.join(directory, "symbols/guides/shell.json");
    const toolDigest = digest(await readFile(script));
    const binaryDigest = digest(await readFile(binary));
    if (toolDigest !== configuration.adapterSha256 || binaryDigest !== configuration.parser.binarySha256)
      throw Error("Shell adapter or parser binary differs from frozen configuration");
    result = await runProvider(binary, [], {
      directory: workspace,
      files: names,
      guides,
      parser: configuration.parser,
    });
    if (digest(await readFile(script)) !== toolDigest || digest(await readFile(binary)) !== binaryDigest)
      throw Error("Shell adapter or parser changed during prebuild");
    result.toolDigest = toolDigest;
  } else if (backend === "sql") {
    if (
      configuration.parser?.version !== "27.29.0" ||
      !/^[a-f0-9]{64}$/.test(configuration.parser?.packageSha256 ?? "") ||
      !/^[a-f0-9]{64}$/.test(configuration.parser?.guidesSha256 ?? "") ||
      !/^[a-f0-9]{64}$/.test(configuration.adapterSha256 ?? "")
    )
      throw Error("MySQL requires frozen parser package, adapter and guide digests");
    const script = path.join(directory, "providers/sql_native.py");
    const guides = path.join(directory, "symbols/guides/sql.json");
    const toolDigest = digest(await readFile(script));
    if (toolDigest !== configuration.adapterSha256)
      throw Error("MySQL adapter differs from frozen configuration");
    const python =
      overrides.python ??
      configuration.pythonCommand ??
      path.join(os.homedir(), ".local/share/docs-symbol-venv/bin/python");
    result = await runProvider(python, [script], {
      directory: workspace,
      files: names,
      guides,
      parser: configuration.parser,
    });
    if (digest(await readFile(script)) !== toolDigest) throw Error("MySQL adapter changed during prebuild");
    result.toolDigest = toolDigest;
  } else if (backend === "operational-config") {
    const script = path.join(directory, "symbols/symbols-operational-config.mjs");
    const siteGuide = path.resolve(directory, "../../assets/symbol-guides/operational-config.json");
    const guides = await stat(siteGuide).then(
      () => siteGuide,
      (error) => {
        if (error.code !== "ENOENT") throw error;
        return path.join(directory, "symbols/guides/operational-config.json");
      },
    );
    const toolDigest = digest(await readFile(script));
    if (
      toolDigest !== configuration.adapterSha256 ||
      digest(await readFile(guides)) !== configuration.guidesSha256
    )
      throw Error("operational configuration adapter or guides differ from frozen configuration");
    result = await indexOperationalConfig(workspace, names, configuration, guides);
    if (digest(await readFile(script)) !== toolDigest)
      throw Error("operational configuration adapter changed during prebuild");
    result.toolDigest = toolDigest;
  } else if (backend === "systemd") {
    const script = path.join(directory, "symbols/providers/symbols-systemd.mjs");
    const guides = path.join(directory, "symbols/guides/systemd.json");
    const toolDigest = digest(await readFile(script));
    if (
      toolDigest !== configuration.adapterSha256 ||
      digest(await readFile(guides)) !== configuration.guidesSha256
    )
      throw Error("systemd adapter or guide corpus differs from frozen configuration");
    result = await indexSystemd(workspace, names, configuration, guides);
    if (digest(await readFile(script)) !== toolDigest) throw Error("systemd adapter changed during prebuild");
    result.toolDigest = toolDigest;
  } else if (backend === "bazelrc") {
    const script = path.join(directory, "symbols/providers/symbols-bazelrc.mjs");
    const guides = path.join(directory, "symbols/guides/bazelrc.json");
    const toolDigest = digest(await readFile(script));
    if (
      toolDigest !== configuration.adapterSha256 ||
      digest(await readFile(guides)) !== configuration.guidesSha256
    )
      throw Error("Bazel rc adapter or guide corpus differs from frozen configuration");
    result = await indexBazelrc(workspace, names, configuration, guides);
    if (digest(await readFile(script)) !== toolDigest)
      throw Error("Bazel rc adapter changed during prebuild");
    result.toolDigest = toolDigest;
  } else if (backend === "go") {
    if (configuration.protocol === "lsp") {
      result = await runLsp("go");
    } else {
      if (
        (configuration.buildFlags ?? []).some((flag) => flag.startsWith("-overlay")) ||
        configuration.environment?.GOFLAGS?.includes("-overlay")
      )
        throw Error("Go overlays are not part of the frozen snapshot contract");
      if (
        (configuration.buildFlags ?? []).some((flag) => /^-mod(?:=|file|$)/.test(flag)) ||
        (configuration.environment?.GOFLAGS && configuration.environment.GOFLAGS !== "-mod=readonly")
      )
        throw Error("Go module inputs must be readonly; configure semantic tags with buildFlags");
      if (configuration.environment?.GOWORK && configuration.environment.GOWORK !== "off")
        throw Error("external Go workspaces are not part of the frozen snapshot contract");
      const module = configuration.module ?? ".";
      if (module !== ".") relativePath(module);
      if (configuration.moduleLock !== undefined && configuration.goPseudoVersionOverride !== undefined)
        throw Error("Go module lock and pseudo-version override cannot share a modfile");
      const moduleLock =
        (await materializeGoModuleLock(workspace, snapshot, configuration)) ??
        (await materializeGoPseudoVersionOverride(workspace, snapshot, configuration));
      const binary = overrides.goBinary ?? path.join(toolRoot, "go-symbols");
      const toolDigest = digest(await readFile(binary));
      result = await runProvider(
        binary,
        [],
        {
          directory: workspace,
          module,
          patterns: configuration.patterns,
          buildFlags: configuration.buildFlags,
        },
        {
          env: {
            PATH: `${path.join(toolRoot, "go1.23.4/bin")}:${process.env.PATH}`,
            GOTOOLCHAIN: "local",
            GOFLAGS: "-mod=readonly",
            GOOS: "linux",
            GOARCH: "amd64",
            CGO_ENABLED: "0",
            GOEXPERIMENT: "",
            GOWORK: "off",
            GOPRIVATE: process.env.GOPRIVATE ?? "",
            GOPROXY: "https://goproxy.cn",
            ...configuration.environment,
            ...goGitTransportEnvironment({ ...process.env, ...configuration.environment }),
            ...(moduleLock ? { GOFLAGS: `-mod=readonly -modfile=${moduleLock.modfile}` } : {}),
          },
        },
      );
      if (moduleLock) await moduleLock.verify();
      if (digest(await readFile(binary)) !== toolDigest) throw Error("Go indexer changed during prebuild");
      result.toolDigest = toolDigest;
    }
  } else if (backend === "dockerfile") {
    const grammar = configuration.grammar;
    if (
      !grammar ||
      grammar.version !== "0.13.0" ||
      !/^[a-f0-9]{64}$/.test(grammar.binarySha256 ?? "") ||
      !/^[a-f0-9]{64}$/.test(grammar.guidesSha256 ?? "") ||
      !/^[a-f0-9]{64}$/.test(configuration.adapterSha256 ?? "")
    )
      throw Error("Dockerfile requires exact frozen adapter, grammar binary and guide corpus digests");
    const python =
      overrides.python ??
      configuration.pythonCommand ??
      path.join(os.homedir(), ".local/share/docs-symbol-venv/bin/python");
    const script = path.join(directory, "providers/dockerfile_native.py");
    const guides = path.join(directory, "symbols/guides/dockerfile.json");
    const toolDigest = digest(await readFile(script));
    if (toolDigest !== configuration.adapterSha256)
      throw Error("Dockerfile adapter differs from frozen configuration");
    result = await runProvider(python, [script], {
      directory: workspace,
      files: names,
      guides,
      grammar,
    });
    if (digest(await readFile(script)) !== toolDigest)
      throw Error("Dockerfile adapter changed during prebuild");
    result.toolDigest = toolDigest;
  } else if (backend === "protobuf") {
    if (
      !["libprotoc 3.6.1", "libprotoc 3.19.6", "libprotoc 3.21.7"].includes(configuration.protoc?.version) ||
      configuration.protoc?.pythonVersion !== "3.20.3" ||
      !/^[a-f0-9]{64}$/.test(configuration.protoc?.binarySha256 ?? "") ||
      !/^[a-f0-9]{64}$/.test(configuration.adapterSha256 ?? "")
    )
      throw Error("Protobuf requires exact protoc, descriptor decoder and adapter digests");
    const python =
      overrides.python ??
      configuration.pythonCommand ??
      path.join(os.homedir(), ".local/share/docs-symbol-venv/bin/python");
    const script = path.join(directory, "providers/protobuf_native.py");
    const toolDigest = digest(await readFile(script));
    if (toolDigest !== configuration.adapterSha256)
      throw Error("Protobuf adapter differs from frozen configuration");
    const version = configuration.protoc.version;
    const resolution = configuration.protoc.bazelResolution;
    if (
      resolution &&
      snapshot.files["MODULE.bazel"]?.hash === resolution.moduleSha256 &&
      version !== resolution.version
    )
      throw Error(`Bazel resolution for this module requires ${resolution.version}`);
    const release =
      version === "libprotoc 3.19.6" ? "3.19.6" : version === "libprotoc 3.21.7" ? "21.7" : null;
    const toolchainId = release ? `protoc-${release}` : "protoc-3.6.1";
    const bundled = release ? path.resolve(directory, `../.cache/symbols/tools/protoc-${release}`) : null;
    const installed = configuration.protoc.command;
    const includeRoot =
      configuration.protoc.includeRoot ?? (release ? path.join(bundled, "include") : "/usr/local/include");
    const binary =
      overrides.protoc ?? installed ?? (release ? path.join(bundled, "bin/protoc") : "/usr/local/bin/protoc");
    if (release) {
      const asset = configuration.protoc.sourceAsset;
      if (
        !asset ||
        asset.path !== `assets/symbol-dependencies/protoc-${release}-toolchain.json` ||
        !/^[a-f0-9]{64}$/.test(asset.sha256 ?? "")
      )
        throw Error(`protoc ${release} needs its exact source asset`);
      const sourceBytes = await readFile(path.resolve(directory, "../..", asset.path));
      if (digest(sourceBytes) !== asset.sha256) throw Error(`protoc ${release} source asset changed`);
      const source = JSON.parse(sourceBytes);
      const distribution = installed ? protocDistribution(source) : source;
      if (
        source.schema !== 1 ||
        source.kind !== "frozen-protoc-toolchain-not-a-project-receipt" ||
        source.version !== configuration.protoc.version ||
        distribution?.binarySha256 !== configuration.protoc.binarySha256 ||
        !/^[a-f0-9]{64}$/.test(source.archive?.sha256 ?? "") ||
        source.archive?.url !==
          `https://github.com/protocolbuffers/protobuf/releases/download/v${release}/protoc-${release}-linux-x86_64.zip`
      )
        throw Error(`incompatible frozen protoc ${release} source asset`);
      if (!installed) {
        const archive = path.resolve(directory, `../.cache/symbols/tools/protoc-${release}-linux-x86_64.zip`);
        if (digest(await readFile(archive)) !== source.archive.sha256)
          throw Error(`cached protoc ${release} archive differs from frozen source asset`);
      }
    }
    result = await runProvider(python, [script], {
      directory: workspace,
      files: names,
      frozenFiles: Object.fromEntries(
        Object.entries(snapshot.files)
          .filter(([, file]) => file.language === "protobuf")
          .map(([name, file]) => [name, file.hash]),
      ),
      includePaths: configuration.includePaths ?? [],
      toolchainImports: configuration.toolchainImports ?? {},
      protoc: { ...configuration.protoc, binary, includeRoot, toolchainId },
    });
    if (digest(await readFile(script)) !== toolDigest)
      throw Error("Protobuf adapter changed during prebuild");
    result.toolDigest = toolDigest;
  } else if (["make", "vimscript", "cmake"].includes(backend)) {
    const grammar = configuration.grammar;
    if (
      !grammar ||
      grammar.version !== "0.13.0" ||
      !/^[a-f0-9]{64}$/.test(grammar.binarySha256 ?? "") ||
      !/^[a-f0-9]{64}$/.test(grammar.guidesSha256 ?? "") ||
      !/^[a-f0-9]{64}$/.test(
        grammar[
          { make: "makeBinarySha256", vimscript: "vimBinarySha256", cmake: "cmakeBinarySha256" }[backend]
        ] ?? "",
      ) ||
      !/^[a-f0-9]{64}$/.test(configuration.adapterSha256 ?? "")
    )
      throw Error(`${backend} requires frozen adapter, grammar, guide and runtime binary digests`);
    const python =
      overrides.python ??
      configuration.pythonCommand ??
      path.join(os.homedir(), ".local/share/docs-symbol-venv/bin/python");
    const script = path.join(
      directory,
      `providers/${{ make: "make_native", vimscript: "vimscript_native", cmake: "cmake_native" }[backend]}.py`,
    );
    const guides = path.join(directory, `symbols/guides/${backend}.json`);
    const toolDigest = digest(await readFile(script));
    if (toolDigest !== configuration.adapterSha256) {
      // Ordinary configured builds explicitly refresh compiler-owned adapters.
      // Make's grammar, guides and executable remain independently frozen and
      // are checked by the adapter; strict historical replay still rejects it.
      if (backend !== "make" || overrides.refreshAdapter !== true)
        throw Error(`${backend} adapter differs from frozen configuration`);
      adapterRefresh = admitInternalAdapter(configuration.adapterSha256, toolDigest, true, backend);
    }
    result = await runProvider(python, [script], {
      directory: workspace,
      files: names,
      guides,
      grammar,
    });
    if (digest(await readFile(script)) !== toolDigest)
      throw Error(`${backend} adapter changed during prebuild`);
    result.toolDigest = toolDigest;
  } else if (backend === "starlark") {
    const grammar = configuration.grammar;
    if (
      !grammar ||
      grammar.version !== "0.13.0" ||
      !/^[a-f0-9]{64}$/.test(grammar.binarySha256 ?? "") ||
      !/^[a-f0-9]{64}$/.test(grammar.guidesSha256 ?? "") ||
      !/^[a-f0-9]{64}$/.test(configuration.adapterSha256 ?? "")
    )
      throw Error("Starlark requires exact frozen adapter, grammar binary and guide corpus digests");
    const python =
      overrides.python ??
      configuration.pythonCommand ??
      path.join(os.homedir(), ".local/share/docs-symbol-venv/bin/python");
    const script = path.join(directory, "providers/starlark_native.py");
    const guides = path.join(directory, "symbols/guides/starlark.json");
    const toolDigest = digest(await readFile(script));
    if (toolDigest !== configuration.adapterSha256)
      throw Error("Starlark adapter differs from frozen configuration");
    result = await runProvider(python, [script], {
      directory: workspace,
      files: names,
      guides,
      grammar,
    });
    if (digest(await readFile(script)) !== toolDigest)
      throw Error("Starlark adapter changed during prebuild");
    result.toolDigest = toolDigest;
  } else {
    if (backend === "python") {
      const toolchain = configuration.toolchain;
      if (
        !toolchain ||
        typeof toolchain !== "object" ||
        Array.isArray(toolchain) ||
        Object.keys(toolchain).sort().join() !== "jedi,jediSha256,parso,parsoSha256,python" ||
        toolchain.python !== "3.11.16" ||
        toolchain.jedi !== "0.19.2" ||
        toolchain.parso !== "0.8.7" ||
        !/^[a-f0-9]{64}$/.test(toolchain.jediSha256 ?? "") ||
        !/^[a-f0-9]{64}$/.test(toolchain.parsoSha256 ?? "")
      )
        throw Error("Python requires exact interpreter, Jedi and Parso semantic toolchain digests");
    }
    if (backend === "clang") {
      const toolchain = configuration.toolchain;
      if (
        !toolchain ||
        typeof toolchain !== "object" ||
        Array.isArray(toolchain) ||
        Object.keys(toolchain).sort().join() !== "bindingSha256,librarySha256,package,version" ||
        toolchain.package !== "libclang" ||
        toolchain.version !== "18.1.1" ||
        !/^[a-f0-9]{64}$/.test(toolchain.bindingSha256 ?? "") ||
        !/^[a-f0-9]{64}$/.test(toolchain.librarySha256 ?? "")
      )
        throw Error("Clang requires exact Python binding and libclang library digests");
    }
    if (!/^[a-f0-9]{64}$/.test(configuration.adapterSha256 ?? ""))
      throw Error(`${backend}: native Python adapter requires a frozen source digest`);
    const python =
      overrides.python ??
      configuration.pythonCommand ??
      path.join(os.homedir(), ".local/share/docs-symbol-venv/bin/python");
    const script = path.join(directory, "providers/python_native.py");
    const toolDigest = digest(await readFile(script));
    if (toolDigest !== configuration.adapterSha256)
      throw Error(`${backend}: native Python adapter differs from frozen configuration`);
    const guides =
      backend === "python" ? path.resolve(directory, "../../assets/symbol-guides/python.json") : undefined;
    if (backend === "python" && configuration.guidesSha256 !== undefined) {
      if (
        !/^[a-f0-9]{64}$/.test(configuration.guidesSha256) ||
        digest(await readFile(guides)) !== configuration.guidesSha256
      )
        throw Error("Python guide corpus differs from frozen configuration");
    }
    const pythonPaths = backend === "python" ? await pythonSourcePath(configuration) : undefined;
    result = await runProvider(
      python,
      [script],
      {
        backend,
        directory: workspace,
        files: names,
        units: configuration.units,
        modulePaths: configuration.modulePaths ?? [],
        sourceErrors: configuration.sourceErrors ?? [],
        toolchain: configuration.toolchain,
        guides: configuration.guidesSha256 ? guides : undefined,
        guidesSha256: configuration.guidesSha256,
      },
      backend === "python" ? { env: { PYTHONPATH: pythonPaths } } : {},
    );
    if (backend === "python" && (await pythonSourcePath(configuration)) !== pythonPaths)
      throw Error("Python frozen source roots changed during prebuild");
    if (digest(await readFile(script)) !== toolDigest) throw Error("native provider changed during prebuild");
    if (
      backend === "python" &&
      configuration.guidesSha256 !== undefined &&
      digest(await readFile(guides)) !== configuration.guidesSha256
    )
      throw Error("Python guide corpus changed during prebuild");
    result.toolDigest = toolDigest;
  }
  // A file returned as a dependency is not evidence that the semantic unit
  // actually analyzed it. Providers must explicitly attest their coverage.
  if (!Array.isArray(result.compiled) || !result.compiled.length)
    throw Error(`${backend}: native provider omitted its compiled-file attestation`);
  const attested = new Set();
  for (const name of result.compiled) {
    relativePath(name, "compiled source");
    if (
      attested.has(name) ||
      !Object.hasOwn(snapshot.files, name) ||
      !nativeLanguages[backend].includes(snapshot.files[name].language) ||
      !Object.hasOwn(result.files, name)
    )
      throw Error(`${backend}: invalid compiled-file attestation: ${name}`);
    attested.add(name);
  }
  for (const [name, file] of Object.entries(result.files)) {
    relativePath(name);
    if (digest(file.text) !== file.hash) throw Error(`native source digest mismatch: ${name}`);
    if (Object.hasOwn(snapshot.files, name) && snapshot.files[name].hash !== file.hash)
      throw Error(`provider did not consume the locked snapshot: ${name}`);
  }
  validateExternalFiles(
    result.files,
    snapshot,
    { ...configuration, externalFiles: { ...externalFiles, ...runtimeFiles } },
    backend,
  );
  if (configuration.externalManifest !== undefined)
    await externalDeclarations(configuration, snapshot, backend);
  if (scopedImplementation) {
    if (scopedImplementation !== (await scopeImplementationFingerprint(scopedBackend)))
      throw Error(`${backend}: scoped implementation changed during collection; no success receipt`);
    result.scopeImplementation = scopedImplementation;
    result.toolDigest = keyOf(result.toolDigest, scopedImplementation);
  }
  if (adapterRefresh) result.adapterRefresh = adapterRefresh;
  return result;
}
