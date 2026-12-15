/** Resolve missing index producers from a host's installed source/tool inputs.
 * Generated configurations are frozen command inputs; repository recipes stay portable. */
import { SNAPSHOT_GO_VERSIONS } from "../symbols/go/go-source-build-identity.mjs";
import path from "node:path";
import { RESOURCE_RUNTIME } from "../../scripts/config/resource-layout.mjs";
import { readFile, mkdir, realpath, lstat } from "node:fs/promises";
import { gunzip } from "node:zlib";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { execFile } from "node:child_process";
import { digest, canonical, keyOf } from "../storage/content-identity.mjs";
import { atomicWrite } from "../storage/store.mjs";
import { projectRequestKey, validateSymbolLock } from "../symbols/symbols-contract.mjs";
import {
  freezeToolchain,
  toolchainSources,
  toolchainInventorySession,
} from "../symbols/symbols-toolchain.mjs";
import { frozenPythonGitSource } from "../symbols/python/frozen-python-git-source.mjs";
import { prepareIndexResources } from "../source/inputs/project-source-preparation.mjs";
import { clangdResourceInventory } from "../symbols/clangd/clangd-native-toolchain.mjs";
import { candidateToolDigest } from "../symbols/providers/symbols-language-candidates.mjs";
import { loadProjectSettings } from "../../scripts/config-runtime.mjs";
import { unwrapPayload } from "../../scripts/page/payload-script.mjs";
import { NAV_LIMIT } from "../navigation/navigation-protocol.mjs";
import { primaryRepository } from "../space/space-config.mjs";
import { prepareTypescriptInstallation } from "./runtime/index-typescript-installation.mjs";
import { preparePrometheusInstallation } from "./runtime/index-prometheus-installation.mjs";
import { prepareCmakeInstallation } from "./cpp/index-cmake-installation.mjs";
import { prepareMakeInstallation } from "./cpp/index-make-installation.mjs";
import { prepareShellInstallation } from "./runtime/index-shell-installation.mjs";
import { prepareNativeGoInstallation } from "./go/index-native-go-installation.mjs";
import { declaredRuntimeRoots } from "../command/host/declared-runtime-roots.mjs";
import { prepareUpstreamGoInstallation } from "./go/index-upstream-go-installation.mjs";
import {
  preparePythonInstallation,
  restoreFrozenPythonRuntime,
} from "./python/index-python-installation.mjs";
import { preparePythonCandidates } from "./python/index-python-candidates-installation.mjs";
import { prepareJediInstallation } from "./python/index-jedi-installation.mjs";
import { prepareJavaInstallation } from "./runtime/index-java-installation.mjs";
import { prepareClangdInstallation } from "./cpp/index-clangd-installation.mjs";
import { prepareCppSysrootInstallation } from "./cpp/index-cpp-sysroot-installation.mjs";
import { prepareCppSdkInstallation } from "./cpp/index-cpp-sdk-installation.mjs";
import { prepareProtobufInstallation } from "./cpp/index-protobuf-installation.mjs";
import { prepareBazelInstallation } from "../symbols/clangd/clangd-bazel.mjs";
import { prepareBazelSdk } from "./cpp/index-bazel-sdk-installation.mjs";
import { prepareGoModuleSources } from "./go/index-go-module-sources.mjs";
import { importWorktreeIndex } from "../storage/dependencies/worktree-index-reuse.mjs";
import { configuredIndexImplementationMatcher } from "../symbols/configured-index.mjs";

const DESCRIPTOR = RESOURCE_RUNTIME;
const GENERATED = "assets/symbol-dependencies/.local";
const decompress = promisify(gunzip);

async function importRuntimeAssets(root, primary, configuration) {
  const assets = new Map();
  const visit = (value) => {
    if (!value || typeof value !== "object") return;
    if (
      typeof value.path === "string" &&
      value.path.startsWith(GENERATED + "/") &&
      /^[a-f0-9]{64}$/u.test(value.sha256 ?? "")
    )
      assets.set(value.path, value);
    for (const child of Object.values(value)) visit(child);
  };
  visit(configuration);
  for (const reference of assets.values()) {
    const relative = path.relative(GENERATED, reference.path);
    if (relative.startsWith("..") || path.isAbsolute(relative)) throw Error("invalid runtime asset path");
    const bytes = await readOptional(path.join(primary, reference.path));
    if (!bytes || digest(bytes) !== reference.sha256) return false;
    const target = path.join(root, reference.path),
      current = await readOptional(target);
    if (!current || digest(current) !== reference.sha256) await atomicWrite(target, bytes);
  }
  return [...assets.values()];
}

async function readOptional(file) {
  try {
    return await readFile(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
function interrupted(signal) {
  signal?.throwIfAborted();
}

function mergeInstallations(base, overrides) {
  const result = { ...base, ...overrides };
  for (const name of ["sourceRepositories", "toolMetadata", "environments"])
    if (base[name] || overrides[name]) result[name] = { ...base[name], ...overrides[name] };
  result.paths = [
    ...new Map([...(base.paths ?? []), ...(overrides.paths ?? [])].map((row) => [row.from, row])).values(),
  ];
  return result;
}

function makeRewriter(paths = []) {
  const entries = paths
    .map((entry) => {
      if (!path.isAbsolute(entry.from ?? "") || !path.isAbsolute(entry.to ?? ""))
        throw Error("index installation paths must name absolute source and installed locations");
      return entry;
    })
    .sort((a, b) => b.from.length - a.from.length);
  const locations = new Map(entries.map(({ from, to }) => [from, to]));
  const pattern = entries.length
    ? new RegExp(entries.map(({ from }) => from.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|"), "gu")
    : null;
  const rewrite = (value) => {
    if (typeof value === "string") {
      return pattern ? value.replace(pattern, (match) => locations.get(match)) : value;
    }
    if (Array.isArray(value)) return value.map(rewrite);
    if (value && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, rewrite(item)]));
    return value;
  };
  return { entries, rewrite };
}

/** This probe only chooses whether to prepare a producer. Normal index loading
 * retains complete validation and corruption recovery; a hint is not acceptance. */
async function hasIndexRoot(cache, id, project, matchesImplementation) {
  const request = projectRequestKey(id, project);
  let hint;
  const receipt = await readOptional(path.join(cache, "receipts", request + ".json"));
  if (receipt) {
    try {
      const value = JSON.parse(receipt);
      if (value.version === 1 && value.project === id && value.request === request) hint = value;
    } catch {
      /* An invalid receipt is not a usable cache hint. */
    }
  }
  if (!(await matchesImplementation(hint))) return false;
  const index = hint?.index ?? project.index;
  if (!/^[a-f0-9]{64}$/u.test(index ?? "")) return false;
  const bytes = await readOptional(path.join(cache, "blobs", index.slice(0, 2), index));
  if (bytes === null || digest(bytes) !== index) return false;
  try {
    const value = JSON.parse(await decompress(unwrapPayload(bytes), { maxOutputLength: NAV_LIMIT }));
    return value.kind === "index" && value.project === id && value.request === request;
  } catch {
    return false;
  }
}

async function saveRuntime(root, manifest) {
  const bytes = Buffer.from(JSON.stringify(manifest) + "\n"),
    sha256 = digest(bytes);
  const file = `${GENERATED}/runtime-${sha256}.json`,
    target = path.join(root, file);
  const prior = await readOptional(target);
  if (!prior || digest(prior) !== sha256) await atomicWrite(target, bytes);
  return { path: file, sha256 };
}
const sourceIdentity = (file) =>
  file ? { hash: file.hash, bytes: file.bytes, language: file.language } : null;

function rebindToolchainSourceRevisions(previous, current, inputs) {
  const changed = [];
  for (const [name, before] of Object.entries(previous)) {
    const after = current[name];
    if (
      !after ||
      before.hash !== after.hash ||
      before.bytes !== after.bytes ||
      before.language !== after.language
    )
      changed.push(name);
  }
  for (const name of Object.keys(current)) if (!Object.hasOwn(previous, name)) changed.push(name);
  if (!changed.length) return;
  for (const input of inputs) {
    const prefix = input.prefix + "/";
    if (!changed.some((name) => name.startsWith(prefix))) continue;
    const names = [...new Set([...Object.keys(previous), ...Object.keys(current)])]
      .filter((name) => name.startsWith(prefix))
      .sort();
    input.owner.revision =
      "frozen-content:" + keyOf(names.map((name) => [name, sourceIdentity(current[name])]));
  }
}

async function resolveConfiguration(root, original, installation, signal, session, cache, previous) {
  const { entries, rewrite } = makeRewriter(installation.paths);
  const configuration = rewrite(original),
    assets = [],
    runtimes = session.runtimes;
  const adapterDigest = async (file) => {
    if (!session.adapterDigests.has(file))
      session.adapterDigests.set(file, readFile(path.join(root, "srcs/compiler", file)).then(digest));
    return session.adapterDigests.get(file);
  };
  const visit = async (before, after, prior, inheritedBackend) => {
    interrupted(signal);
    if (!before || typeof before !== "object") return;
    const installedEnvironment = installation.environments?.[before.backend];
    if (installedEnvironment) after.environment = { ...after.environment, ...rewrite(installedEnvironment) };
    if (before.server?.sourceAsset) {
      const reference = before.server.sourceAsset;
      const assetKey = keyOf(reference.path, reference.sha256);
      if (!session.declaredRuntimes.has(assetKey))
        session.declaredRuntimes.set(
          assetKey,
          readFile(path.join(root, reference.path)).then((bytes) => {
            if (digest(bytes) !== reference.sha256)
              throw Error("declared index runtime asset changed: " + reference.path);
            return JSON.parse(bytes);
          }),
        );
      const old = await session.declaredRuntimes.get(assetKey);
      let previousManifest;
      if (before.backend === "basedpyright") {
        const previousAsset = prior?.server?.sourceAsset;
        if (previousAsset) {
          const bytes = await readOptional(path.join(root, previousAsset.path));
          if (bytes) {
            if (digest(bytes) !== previousAsset.sha256)
              throw Error("previous index runtime asset changed: " + previousAsset.path);
            previousManifest = JSON.parse(bytes);
          }
        }
      }
      const consumedRoots = declaredRuntimeRoots(old, before);
      const server = after.server;
      let runtimeRewrite = rewrite;
      let restored;
      const runtimeRoots = consumedRoots.filter(
        (row) =>
          before.backend === "java" ||
          before.server.command.startsWith(row.root + path.sep) ||
          row.files.some((file) => ["bin/go", "bin/node", "bin/python3.11", "bin/java"].includes(file.path)),
      );
      const missingRuntime = (
        await Promise.all(
          runtimeRoots.map((row) =>
            realpath(rewrite(row.root)).catch((error) => {
              if (["ENOENT", "ENOTDIR"].includes(error.code)) return null;
              throw error;
            }),
          ),
        )
      ).some((value) => !value);
      // Only replace the upstream service. A native-12 installation also
      // supplies assembler navigation and must keep its own implementation.
      const snapshotGo =
        session.preferLocal &&
        (before.backend ?? inheritedBackend) === "go" &&
        server.version === "v0.17.1" &&
        server.args?.length === 1 &&
        server.args[0] === "serve";
      if (
        snapshotGo ||
        missingRuntime ||
        !(await realpath(server.command).catch((error) => {
          if (["ENOENT", "ENOTDIR"].includes(error.code)) return null;
          throw error;
        }))
      ) {
        restored =
          (await prepareNativeGoInstallation(root, server, after.environment, { signal })) ??
          (await prepareUpstreamGoInstallation(root, server, { signal })) ??
          (before.backend === "basedpyright"
            ? await preparePythonInstallation(root, old, { signal, previousManifest })
            : null) ??
          (before.backend === "java"
            ? await prepareJavaInstallation(root, old, reference, { signal })
            : null);
        if (restored) {
          const commandRoot = old.roots.find((row) => before.server.command.startsWith(row.root + path.sep));
          const sdkRoot = old.roots.find((row) =>
            row.files.some((file) => file.path === "src/cmd/asm/internal/asm/parse.go"),
          );
          const sdk = restored.roots?.find((row) =>
            row.files.some((file) => file.path === "src/cmd/asm/internal/asm/parse.go"),
          );
          const locations = (
            restored.replacements?.map(({ from, to }) => [from, to]) ?? [
              [before.server.command, restored.command],
              [commandRoot?.root, path.dirname(restored.command)],
              [sdkRoot?.root, sdk?.root],
            ]
          ).filter(([from, to]) => from && to);
          const local = makeRewriter(
            locations.flatMap(([from, to]) => [
              { from, to },
              { from: rewrite(from), to },
            ]),
          ).rewrite;
          runtimeRewrite = (value) => local(rewrite(value));
          Object.assign(after, local(after));
          Object.assign(server, after.server, {
            command: restored.command,
            ...(restored.version ? { version: restored.version } : {}),
            ...(restored.binarySha256 ? { sha256: restored.binarySha256 } : {}),
            ...(restored.sourceBuild ? { sourceBuild: restored.sourceBuild } : {}),
            ...(restored.configurationDirectory
              ? { configurationDirectory: restored.configurationDirectory }
              : {}),
          });
          after.server = server;
        }
      }
      if (before.backend === "basedpyright" && !restored)
        await restoreFrozenPythonRuntime(root, previousManifest ?? old, undefined, { signal });
      if (
        ["v0.17.1", ...SNAPSHOT_GO_VERSIONS, "v0.17.1+docs.error-method.12"].includes(server.version) ||
        (before.backend === "go" && before.diagnosticModules !== undefined)
      ) {
        const replacements = await prepareGoModuleSources(
          root,
          old,
          reference,
          consumedRoots,
          runtimeRewrite,
          {
            signal,
            moduleLock: before.moduleLock,
            diagnosticModules: before.diagnosticModules,
            moduleCache: before.settings?.gopls?.env?.GOMODCACHE ?? before.environment?.GOMODCACHE,
          },
        );
        if (replacements.length) {
          const previousRewrite = runtimeRewrite;
          const local = makeRewriter(
            replacements.flatMap(({ from, to }) => [
              { from, to },
              { from: previousRewrite(from), to },
            ]),
          ).rewrite;
          runtimeRewrite = (value) => local(previousRewrite(value));
          Object.assign(after, local(after));
          Object.assign(server, after.server);
          after.server = server;
        }
      }
      // A declared Python SDK root is a host location of a generated projection,
      // not an installable tool: the asset names it by projection so any host can
      // rebuild the exact selected Git blobs under its own cache.
      const pythonProjections = new Map(
        (old.pythonContext?.dependencies ?? []).map((row) => [row.projection, row]),
      );
      // A projection can only be rebuilt from its declared repository. Restore
      // every one this host has not generated yet in a single configured sync,
      // so a fresh checkout needs nothing beyond these declarations.
      const pythonProjection = (value) =>
        /(?:^|\/)python-git-sources\/([a-f0-9]{64})\/files$/u.exec(value ?? "")?.[1];
      const authoredSourceInputs = before.server.sourceInputs ?? [];
      const declared = new Map();
      for (const value of [
        ...consumedRoots.map((row) => row.root),
        ...authoredSourceInputs.map((input) => input.root),
      ]) {
        const projection = pythonProjection(value);
        if (projection && pythonProjections.has(projection))
          declared.set(projection, pythonProjections.get(projection));
      }
      const absent = [];
      for (const [projection, row] of declared) {
        if (await lstat(path.join(cache, "python-git-sources", projection, "files")).catch(() => null))
          continue;
        if (!row.declaration?.path?.startsWith("PROJECTS/"))
          throw Error("Python SDK projection declares no repository: " + row.id);
        absent.push(row.declaration.path);
      }
      if (absent.length) await prepareIndexResources(root, absent, { signal });
      const pythonRoot = async (value, projection = pythonProjection(value)) => {
        if (!projection) return runtimeRewrite(value);
        const local = path.join(cache, "python-git-sources", projection, "files");
        const known = await lstat(local).catch(() => null);
        if (known?.isDirectory()) return local;
        if (known) throw Error("Python SDK projection location is not a directory: " + local);
        const row = pythonProjections.get(projection);
        if (!row)
          throw Error(
            "index runtime declares a Python SDK projection that its asset does not describe: " + projection,
          );
        const frozen = await frozenPythonGitSource({
          root,
          cache,
          repository: row.declaration?.path,
          revision: row.declaration?.revision,
          modulePath: row.declaration?.modulePath ?? "",
        });
        if (frozen.identity !== row.projection || frozen.inventoryDigest !== row.inventoryDigest)
          throw Error("Python SDK projection no longer matches the declared frozen source: " + row.id);
        return frozen.root;
      };
      const roots = [
        ...new Set(
          await Promise.all(
            consumedRoots.flatMap((row) => [
              pythonRoot(row.root),
              ...entries
                .filter((entry) => entry.from === row.root)
                .flatMap((entry) => entry.additionalRoots ?? []),
            ]),
          ),
        ),
      ];
      // Resolve the projection from the original asset path before a host alias
      // can point it into a differently named installation directory.
      for (const [index, input] of (server.sourceInputs ?? []).entries())
        input.root = await pythonRoot(input.root, pythonProjection(authoredSourceInputs[index]?.root));
      // The analysis server must search the same projected Git blobs that
      // the inventory above authenticates. Host aliases can still point to
      // an older checkout, even when that directory happens to exist.
      const analysis = before.settings?.["basedpyright.analysis"];
      if (before.backend === "basedpyright" && Array.isArray(analysis?.extraPaths)) {
        const paths = after.settings["basedpyright.analysis"].extraPaths;
        for (const [index, originalPath] of analysis.extraPaths.entries()) {
          const projection = pythonProjection(originalPath);
          if (declared.has(projection)) paths[index] = await pythonRoot(originalPath, projection);
        }
      }
      server.command = await realpath(server.command);
      const metadata = restored ?? installation.toolMetadata?.[before.server.sha256];
      if (metadata?.version !== undefined) server.version = metadata.version;
      const sources = [
        ...new Map(
          [...old.sources, ...(metadata?.sources ?? [])].map((source) => [canonical(source), source]),
        ).values(),
      ];
      const runtimeKey = keyOf(
        reference,
        server.command,
        server.version,
        roots,
        sources,
        metadata?.sourceBuild ?? null,
        metadata?.nativeAssemblerPatch ?? null,
      );
      let runtime = runtimes.get(runtimeKey);
      if (!runtime) {
        const fresh = await freezeToolchain({
          command: server.command,
          version: server.version,
          roots,
          sources,
          inventory: session.inventory,
        });
        if (old.context) fresh.context = old.context;
        // The Java collector consumes this exact binary/source artifact map
        // before asking JDT for attached text. Losing it invokes the decompiler
        // for shaded classes whose source is absent from the frozen archive.
        if (old.mavenSourcePreparation)
          fresh.mavenSourcePreparation = runtimeRewrite(old.mavenSourcePreparation);
        if (metadata?.sourceBuild) fresh.sourceBuild = metadata.sourceBuild;
        if (metadata?.nativeAssemblerPatch) fresh.nativeAssemblerPatch = metadata.nativeAssemblerPatch;
        runtime = { fresh, asset: await saveRuntime(root, fresh) };
        runtimes.set(runtimeKey, runtime);
      }
      rebindToolchainSourceRevisions(
        toolchainSources(old, before.server.sourceInputs ?? []).files,
        toolchainSources(runtime.fresh, server.sourceInputs ?? []).files,
        server.sourceInputs ?? [],
      );
      server.sha256 = runtime.fresh.binarySha256;
      server.sourceAsset = runtime.asset;
      assets.push(server.sourceAsset);
      after.adapterSha256 = await adapterDigest("symbols/lsp/symbols-lsp-native.mjs");
      session.candidateTool ??= candidateToolDigest(root, { signal });
      after.candidateToolSha256 = await session.candidateTool;
    } else if (before.backend === "typescript" && before.toolchainAsset) {
      const bytes = await readFile(path.join(root, before.toolchainAsset.path));
      if (digest(bytes) !== before.toolchainAsset.sha256)
        throw Error("declared TypeScript runtime asset changed");
      const old = JSON.parse(bytes),
        specification =
          installation.typescript ??
          (await prepareTypescriptInstallation(root, old, after.toolVersion, signal));
      const fresh = await freezeToolchain({
        command: specification.command,
        version: after.toolVersion,
        roots: specification.roots,
        sources: old.sources,
        inventory: session.inventory,
      });
      after.toolchainAsset = await saveRuntime(root, fresh);
      assets.push(after.toolchainAsset);
      after.adapterSha256 = await adapterDigest("symbols/typescript/symbols-typescript.mjs");
    } else if (before.backend && before.adapterSha256) {
      let file;
      if (
        ["make", "vimscript", "cmake", "dockerfile", "protobuf", "starlark", "sql"].includes(before.backend)
      )
        file = `providers/${before.backend}_native.py`;
      else if (before.backend === "shell") file = "providers/shell_native.go";
      else if (["python", "clang"].includes(before.backend)) file = "providers/python_native.py";
      else if (before.backend === "vue") file = "symbols/typescript/symbols-vue.mjs";
      else if (before.backend === "operational-config") file = "symbols/symbols-operational-config.mjs";
      else file = `symbols/providers/symbols-${before.backend}.mjs`;
      after.adapterSha256 = await adapterDigest(file);
      if (before.backend === "python")
        after.pythonCommand = (await prepareJediInstallation(root, { signal })).command;
      if (before.backend === "protobuf") {
        const runtime = await prepareProtobufInstallation(root, before, { signal });
        if (runtime) {
          const { pythonCommand, ...protoc } = runtime;
          after.pythonCommand = pythonCommand;
          Object.assign(after.protoc, protoc);
        }
      }
      if (["make", "vimscript", "cmake", "dockerfile", "starlark"].includes(before.backend)) {
        const runtime = await preparePythonCandidates(root, { signal });
        after.pythonCommand = runtime.command;
        after.grammar.binarySha256 =
          runtime.grammarSha256[before.backend === "vimscript" ? "vim" : before.backend];
      }
      if (before.backend === "make") {
        const make = await prepareMakeInstallation(root, after.grammar, installation.make, { signal });
        if (make) {
          after.grammar.makeCommand = make.command;
          after.grammar.makeBinarySha256 = make.sha256;
        }
      }
      if (before.backend === "shell") {
        const shell = await prepareShellInstallation(
          root,
          after.parser,
          after.adapterSha256,
          installation.shell,
          {
            signal,
          },
        );
        if (shell) {
          after.parser.command = shell.command;
          after.parser.binarySha256 = shell.sha256;
        }
      }
    }
    for (const [name, value] of Object.entries(before)) {
      if (name === "server" || name === "toolchainAsset") continue;
      // Platform configurations keep the service in the variant and the
      // backend on the parent. Select the same producer as for a standalone
      // module without changing the variant's environment or source roots.
      if (name === "variants" && before.backend === "go" && value) {
        for (const [platform, variant] of Object.entries(value))
          await visit(variant, after[name][platform], prior?.[name]?.[platform], before.backend);
      } else if (Array.isArray(value))
        for (let index = 0; index < value.length; index++)
          await visit(value[index], after[name][index], prior?.[name]?.[index]);
      else if (value && typeof value === "object") await visit(value, after[name], prior?.[name]);
    }
  };
  await visit(original, configuration, previous);
  if (configuration.clangd) {
    const target = configuration.clangd;
    if (target.buildSystem === "bazel")
      Object.assign(target.bazel, await prepareBazelInstallation(root, target.bazel, { signal }));
    const installed = await prepareClangdInstallation(root, target, installation.clangd ?? {}, {
      signal,
      primary: session.primary,
      explicit: Boolean(session.explicit) && !session.preferLocal,
    });
    if (installed.projectOverrides?.[installation.project])
      Object.assign(target, rewrite(installed.projectOverrides[installation.project]));
    if (installation.protoc && (target.protocCommand || target.buildSystem === "cmake")) {
      target.protocCommand = await realpath(installation.protoc.command);
      target.protocSha256 = digest(await readFile(target.protocCommand));
      target.protocVersion = installation.protoc.version;
    }
    // Project flags/header contexts describe this build. Installed executable
    // and resource bytes are selected afterwards for the current host.
    if (installed.nativeToolchain) {
      const native = rewrite(installed.nativeToolchain);
      const inputs = new Map(
        [...(target.nativeToolchain?.inputs ?? []), ...(native.inputs ?? [])].map((input) => [
          input.directory,
          input,
        ]),
      );
      target.nativeToolchain = {
        ...target.nativeToolchain,
        ...native,
        ...(inputs.size ? { inputs: [...inputs.values()] } : {}),
      };
    }
    if (installed.queryServerIndexPolicy) target.queryServerIndexPolicy = installed.queryServerIndexPolicy;
    if (installed.command) {
      target.command = installed.command;
      target.sha256 = digest(await readFile(installed.command));
    }
    if (installed.resourceDirectory && target.nativeToolchain) {
      const actual = await clangdResourceInventory(installed.resourceDirectory);
      target.nativeToolchain.resourceDirectory = actual.root;
      target.nativeToolchain.resourceDigest = actual.digest;
    }
    if (installed.lexicalDirectory) {
      const directory = installed.lexicalDirectory,
        bindings = [];
      for (const name of ["__init__.py", "cindex.py", "enumerations.py"])
        bindings.push([name, digest(await readFile(path.join(directory, "clang", name)))]);
      target.lexical = {
        toolVersion: "17.0.6",
        directory,
        librarySha256: digest(await readFile(path.join(directory, "clang/native/libclang.so"))),
        bindingsSha256: keyOf("libclang-python-bindings/1", bindings),
      };
    }
    if (target.buildSystem === "bazel") await prepareBazelSdk(root, target, { signal });
  }
  const sdk = await prepareCppSdkInstallation(root, configuration, { signal });
  if (sdk.length) Object.assign(configuration, makeRewriter(sdk).rewrite(configuration));
  const sysroot = await prepareCppSysrootInstallation(root, configuration.clangd, { signal });
  if (sysroot.length) Object.assign(configuration, makeRewriter(sysroot).rewrite(configuration));
  await preparePrometheusInstallation(root, configuration.clangd, { signal });
  await prepareCmakeInstallation(root, configuration.clangd, signal);
  return { configuration, assets };
}

// A site can explicitly select a complete installation for its SDK, while
// opting into this checkout's source-built servers. Other pins are untouched.
async function preferLocalServers(primary, installation) {
  if (!installation) return false;
  try {
    const { stdout } = await promisify(execFile)(
      "git",
      ["-C", primary, "config", "--local", "--get", "airi.indexSdk"],
      { timeout: 5000 },
    );
    return stdout.trim() === path.resolve(installation);
  } catch {
    return false;
  }
}

export async function prepareHostIndexRuntime(
  root,
  { projects, signal, environment = process.env, explicitCollection = false } = {},
) {
  root = await realpath(root);
  interrupted(signal);
  const rawBytes = await readFile(path.join(root, "symbols.lock.json"));
  const lock = validateSymbolLock(JSON.parse(rawBytes)),
    logicalLockSha256 = digest(rawBytes);
  const selected = [...new Set(projects ?? Object.keys(lock.projects))];
  for (const id of selected) if (!lock.projects[id]) throw Error("unknown index project: " + id);
  const descriptorPath = path.join(root, DESCRIPTOR),
    previousBytes = await readOptional(descriptorPath);
  let previous;
  try {
    previous = previousBytes ? JSON.parse(previousBytes) : null;
  } catch {
    /* Rebuild a damaged local projection. */
  }
  if (
    previous?.schema !== "host-index-runtime/1" ||
    previous.host?.platform !== process.platform ||
    previous.host?.arch !== process.arch
  )
    previous = null;
  const candidates = environment.AIRI_DOCS_INDEX_INSTALLATION
    ? [path.resolve(environment.AIRI_DOCS_INDEX_INSTALLATION)]
    : [
        path.join(root, ".cache/index-installation.json"),
        path.join(homedir(), ".local/share/docs-symbol-tools/index-installation.json"),
        path.join(primaryRepository(root), ".cache/index-installation.json"),
      ];
  let installationPath = candidates[0];
  const installations = [];
  for (const candidate of new Set(candidates)) {
    const bytes = await readOptional(candidate);
    if (bytes) {
      try {
        const value = JSON.parse(bytes);
        if (value.schema !== "index-installation/1") throw Error("unsupported index installation schema");
        installations.push({ file: candidate, bytes, value });
      } catch (error) {
        if (environment.AIRI_DOCS_INDEX_INSTALLATION)
          throw Error(`invalid explicit index installation configuration: ${candidate}`, { cause: error });
      }
    }
  }
  if (installations.length) installationPath = installations[0].file;
  // A checkout can supply repository-specific paths while still using the
  // complete host toolchain installation. An explicit path is used by itself.
  const installation = installations
    .map(({ value }) => value)
    .reverse()
    .reduce(mergeInstallations, { schema: "index-installation/1", paths: [] });
  const installationSha256 =
    installations.length > 1
      ? keyOf(installation)
      : installations.length
        ? digest(installations[0].bytes)
        : null;
  const settings = loadProjectSettings(root),
    cache = path.join(root, settings.site.buildCacheDir, "symbols");
  const primary = primaryRepository(root),
    primaryCache = path.join(primary, settings.site.buildCacheDir, "symbols");
  let shared;
  if (primary !== root) {
    try {
      shared = JSON.parse(await readOptional(path.join(primary, DESCRIPTOR)));
    } catch {
      /* A missing or damaged primary hint does not prevent local restoration. */
    }
    if (
      shared?.schema !== "host-index-runtime/1" ||
      shared.host?.platform !== process.platform ||
      shared.host?.arch !== process.arch ||
      shared.installation?.sha256 !== installationSha256
    )
      shared = null;
  }
  const rows = {},
    resolvedAssets = [],
    prepared = [];
  let missingProjects = 0;
  // Keep unselected entries only when their logical producer is unchanged.
  for (const [id, row] of Object.entries(previous?.projects ?? {})) {
    if (
      previous.installation?.sha256 === installationSha256 &&
      lock.projects[id] &&
      row.logicalRequest === projectRequestKey(id, lock.projects[id])
    )
      rows[id] = row;
  }
  const explicit = environment.AIRI_DOCS_INDEX_INSTALLATION;
  const session = {
    primary,
    explicit,
    preferLocal: await preferLocalServers(primary, explicit),
    declaredRuntimes: new Map(),
    runtimes: new Map(),
    inventory: toolchainInventorySession(),
    adapterDigests: new Map(),
  };
  const matchesPreparedReceipt = (configuration) => {
    if (!explicitCollection) return configuredIndexImplementationMatcher(configuration);
    // Explicit collection reuses only a receipt for the complete prebuild
    // implementation. Older configured roots still serve ordinary builds.
    let implementation;
    return (receipt) => {
      if (typeof receipt?.implementation !== "string") return false;
      implementation ??= import("../symbols/acceptance/symbols-prebuild.mjs").then(
        ({ prebuildImplementation }) => prebuildImplementation(configuration),
      );
      return implementation.then((expected) => receipt.implementation === expected);
    };
  };
  for (const id of selected) {
    interrupted(signal);
    const project = lock.projects[id],
      logicalRequest = projectRequestKey(id, project),
      matchesLogicalImplementation = matchesPreparedReceipt(project.configuration),
      prior = rows[id];
    if (
      prior &&
      prior.resolvedRequest === projectRequestKey(id, { ...project, configuration: prior.configuration })
    ) {
      const resolvedProject = { ...project, configuration: prior.configuration };
      delete resolvedProject.index;
      const matchesImplementation = matchesPreparedReceipt(prior.configuration);
      if (await hasIndexRoot(cache, id, resolvedProject, matchesImplementation)) continue;
    }
    delete rows[id];
    if (await hasIndexRoot(cache, id, project, matchesLogicalImplementation)) continue;
    if (primary !== root) {
      const sharedRow = shared?.projects?.[id];
      if (
        sharedRow?.logicalRequest === logicalRequest &&
        sharedRow.resolvedRequest ===
          projectRequestKey(id, { ...project, configuration: sharedRow.configuration })
      ) {
        const resolvedProject = { ...project, configuration: sharedRow.configuration };
        delete resolvedProject.index;
        const matchesImplementation = matchesPreparedReceipt(sharedRow.configuration);
        if (await hasIndexRoot(primaryCache, id, resolvedProject, matchesImplementation)) {
          const assets = await importRuntimeAssets(root, primary, sharedRow.configuration);
          if (
            assets &&
            (await importWorktreeIndex(cache, primaryCache, id, resolvedProject, {
              signal,
              acceptReceipt: matchesImplementation,
            }))
          ) {
            rows[id] = sharedRow;
            resolvedAssets.push(...assets);
            prepared.push(id);
            continue;
          }
        }
      }
      if (
        (await hasIndexRoot(primaryCache, id, project, matchesLogicalImplementation)) &&
        (await importWorktreeIndex(cache, primaryCache, id, project, {
          signal,
          acceptReceipt: matchesLogicalImplementation,
        }))
      )
        continue;
    }
    missingProjects++;
    const resolved = await resolveConfiguration(
      root,
      project.configuration,
      { ...installation, project: id, projectRoot: project.root },
      signal,
      session,
      cache,
      prior?.configuration,
    );
    if (canonical(resolved.configuration) === canonical(project.configuration)) continue;
    rows[id] = {
      logicalRequest,
      configuration: resolved.configuration,
      resolvedRequest: projectRequestKey(id, { ...project, configuration: resolved.configuration }),
    };
    resolvedAssets.push(...resolved.assets);
    prepared.push(id);
  }
  if (!Object.keys(rows).length && !previousBytes)
    return {
      changed: false,
      descriptor: null,
      descriptorPath,
      projects: [],
      resolvedAssets: [],
      missingProjects,
    };
  const descriptor = {
    schema: "host-index-runtime/1",
    logicalLockSha256,
    host: { platform: process.platform, arch: process.arch },
    installation: {
      path: installations.length ? installationPath : null,
      sha256: installationSha256,
      source: installations.length ? "registered" : "automatic",
    },
    projects: rows,
  };
  const bytes = Buffer.from(JSON.stringify(descriptor, null, 2) + "\n");
  const changed = !previousBytes || !previousBytes.equals(bytes);
  if (changed) {
    await mkdir(path.dirname(descriptorPath), { recursive: true });
    await atomicWrite(descriptorPath, bytes);
  }
  return { changed, descriptor, descriptorPath, projects: prepared, resolvedAssets, missingProjects };
}
