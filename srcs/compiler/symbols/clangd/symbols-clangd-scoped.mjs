/** Compiler queries over document seeds and related declaration ranges, never reference closure. */
import path from "node:path";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { exec, execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { canonical, keyOf, digest } from "../../storage/content-identity.mjs";
import { ContentStore } from "../../storage/store.mjs";
import {
  readSemanticCheckpoint,
  semanticCheckpointTransaction,
  writeSemanticCheckpoint,
  withSemanticCheckpointTransaction,
} from "../../semantic/article/semantic-checkpoint-transaction.mjs";
import { clangdAuthoredDomain } from "./clangd-authored-domain.mjs";
import {
  createClangdScopedCheckpointWriter,
  readClangdScopedCheckpoint,
} from "./clangd-scoped-checkpoint.mjs";
import { readClangdInitialization, saveClangdInitialization } from "./clangd-initialization-cache.mjs";
import { materializeSnapshot, auditSnapshot } from "../symbols-snapshot.mjs";
import { startLanguageServer } from "../lsp/symbols-lsp.mjs";
import {
  ClangdFileSession,
  CLANGD_FILE_SESSION_POLICY,
  CLANGD_ISSUED_HIERARCHY_POLICY,
} from "./symbols-clangd-file-session.mjs";
import {
  CLANGD17_FROZEN_VARIANT,
  frozenClangdSession,
  isolatedClangdReaderContract,
} from "./clangd17-reader-contract.mjs";
import { prepareNativeClangdToolchain } from "./clangd-native-toolchain.mjs";
import { clangdGeneratedReaderPaths, readClangdGeneratedSource } from "./clangd-generated-inventory.mjs";
import { SourcePositions } from "../symbols-mapping.mjs";
import { compilerLexicalCandidates } from "./symbols-clangd-lexical.mjs";
import {
  SemanticScope,
  semanticFileInScope,
  compileClangdContexts,
  mergeRanges,
  isTestSource,
} from "../symbols-scope.mjs";
import { validateSemanticOutput } from "../symbols-validation.mjs";
import { withDiagnosticContext } from "../../execution/diagnostics.mjs";
import { collectClangdReaderFeatures } from "./symbols-clangd-reader.mjs";
import { attachLspReaderDelivery } from "../lsp/reader/symbols-lsp-reader-native.mjs";
import { sealInputs, checkpointInputSeal } from "../providers/symbols-input-seal.mjs";
import {
  clangdIndexJobs,
  clangdQueryLanes,
  clangdFileLanes,
  clangdServerLanes,
  clangdQueryBarrier,
  clangdFileQueryConcurrency,
  createSharedLimiter,
  partitionQueryClients,
  createLeastBusyClientPool,
} from "./clangd-query-scheduling.mjs";
import { mapPool } from "../../../scripts/config/hardware.mjs";
import {
  CLANGD_INDEX_ABI,
  CLANGD_QUERY_ABI,
  clangdBuildDirectory,
  prepareClangdWorkspace,
  clangdBuildCommand,
  frozenHeaderEntries,
  generatedProtoOutputs,
  clangdDocumentPath,
  frozenFileLocation,
  astHoverCandidates,
  semanticCandidates,
  clangdReferenceKey,
  clangdConfigHome,
  defaultClangdCommand,
} from "./symbols-clangd.mjs";

const execute = promisify(execFile);
const executeShell = promisify(exec);
const markdown = (value) =>
  typeof value === "string"
    ? value
    : Array.isArray(value)
      ? value.map(markdown).join("\n")
      : (value?.value ?? "");
const locationValues = (value) => (Array.isArray(value) ? value : value ? [value] : []);
const relationMethods = {
  definitions: "definition",
  declarations: "declaration",
  typeDefinitions: "typeDefinition",
  implementations: "implementation",
  references: "references",
};

/** The service sees the entire database, not only real translation units.
 * A header command can affect the background corpus or command inference in
 * another main-file lease. Keep physical bindings conservative until C++ has
 * a separately verified relocation protocol; never erase semantic inputs. */
export function clangdRawQueryContext({
  namespace,
  snapshot,
  commands,
  tool,
  executableHash,
  globalConfig,
  nativeToolchain = null,
}) {
  if (
    typeof namespace !== "string" ||
    !namespace ||
    typeof tool !== "string" ||
    !tool ||
    !/^[a-f0-9]{64}$/u.test(snapshot ?? "") ||
    !/^[a-f0-9]{64}$/u.test(executableHash ?? "") ||
    !Array.isArray(commands) ||
    !commands.length ||
    commands.some(
      (entry) =>
        !entry ||
        typeof entry.file !== "string" ||
        typeof entry.directory !== "string" ||
        (typeof entry.command !== "string" && !Array.isArray(entry.arguments)),
    ) ||
    (globalConfig !== null && typeof globalConfig !== "string")
  )
    throw Error("incomplete clangd raw compilation context");
  if (nativeToolchain !== null && !/^[a-f0-9]{64}$/u.test(nativeToolchain))
    throw Error("invalid native clangd toolchain identity");
  const inputs = [
    "clangd-full-database-query-context/1",
    namespace,
    CLANGD_QUERY_ABI,
    snapshot,
    commands,
    tool,
    executableHash,
    globalConfig,
  ];
  return nativeToolchain === null ? keyOf(...inputs) : keyOf(...inputs, nativeToolchain);
}

/** Legacy clangd scope v1 explicitly listed its direct header owners before
 * the shared project-only default existed. Keep that declared delivery
 * contract on read; never let a new language's default silently remove old
 * C++ targets. An explicit project-only choice remains authoritative. */
export function clangdSemanticScope(configuration = {}) {
  return configuration.externalPolicy === undefined &&
    configuration.version === 1 &&
    Array.isArray(configuration.directDependencies) &&
    configuration.directDependencies.length
    ? { ...configuration, externalPolicy: "direct-dependencies" }
    : configuration;
}

export function clangdCollectedCapabilities(symbols, hasHovers = false) {
  const actions = Object.fromEntries(
    Object.values(relationMethods).map((action) => [action, "not-applicable"]),
  );
  for (const symbol of symbols)
    for (const [relation, action] of Object.entries(relationMethods))
      if (symbol.capabilities?.[relation] === "available") actions[action] = "dynamic";
  actions.hover = hasHovers ? "dynamic" : "not-applicable";
  return actions;
}

export const CLANGD_INDIRECT_SIGNATURE_RECURSION_BOUNDARY = "indirect-dependency-signature-recursion";
export const indexClangdContexts = compileClangdContexts;
export function allowClangdAssociatedContextExpansion({ full, ownerDepth, contexts, offset }) {
  return (
    full ||
    ownerDepth === 0 ||
    contexts.some(
      (context) =>
        !context.signatureOnly && context.ranges.some(([start, end]) => start <= offset && offset < end),
    )
  );
}
export function allowClangdReferenceDelivery({ ownerDepth, externalPolicy, deliveryPolicy }) {
  // Result membership is a compilation/scope property, never a property of
  // which unrelated query happened to deliver a file first. References admit
  // target bytes only; SemanticScope.target does not enqueue their semantics.
  return (
    deliveryPolicy === "frozen-targets" ||
    ownerDepth === 0 ||
    (externalPolicy === "direct-dependencies" && ownerDepth === 1)
  );
}

/** Retain genuine navigation to an indirect signature without recursively
 * enumerating that dependency's type graph or admitting reference-only files. */
export function admitClangdScopedTarget(scope, location, relation, from, expand = true) {
  if (
    relation === "references" &&
    !allowClangdReferenceDelivery({
      ownerDepth: scope.ownership.ownerOf(location.file).depth,
      externalPolicy: scope.externalPolicy,
      deliveryPolicy: scope.deliveryPolicy,
    })
  ) {
    scope.boundaries.set(`${from}\0${relation}\0${location.file}`, {
      from,
      relation,
      file: location.file,
      reason: "reference-target-outside-declared-delivery-scope",
    });
    return false;
  }
  if (relation !== "references" && !expand) {
    if (!scope.admitTarget(location.file, relation, from)) return false;
    scope.boundaries.set(`${from}\0${relation}\0${location.file}:${location.start}`, {
      from,
      relation,
      file: location.file,
      reason: CLANGD_INDIRECT_SIGNATURE_RECURSION_BOUNDARY,
    });
    return true;
  }
  return clangdNavigationTarget(scope, location, relation, from);
}

/** clangd refuses a guarded self-include only when the header itself is the
 * synthetic main file. The same directive is harmless in a production TU.
 * Keep this exception exact: real compile command, canonical guard pair,
 * exact self-include, and clang's dedicated preamble diagnostic code. */
export function guardedSelfIncludePreambleDiagnostic(name, text, diagnostic, compiled) {
  if (!compiled || diagnostic?.severity !== 1 || diagnostic.code !== "pp_including_mainfile_in_preamble")
    return false;
  const guard = /^\s*#\s*ifndef\s+([A-Za-z_]\w*)\s*\r?\n\s*#\s*define\s+\1\b/mu.exec(text)?.[1];
  if (!guard) return false;
  return [...text.matchAll(/^[ \t]*#[ \t]*include[ \t]*"([^"]+)"/gmu)].some(
    (match) => match[1] === name || name.endsWith(`/${match[1]}`),
  );
}

/** Candidates are derived from compiler answers rather than read back from the
 * query inputs, so a checkpoint is reusable only while the derivation that
 * produced them is unchanged. The rest of the key covers the raw LSP inputs
 * (document, command, tool); this projection covers how those answers become
 * candidate positions and must move whenever that derivation moves. */
export const CLANGD_CANDIDATE_PROJECTION = 2;

export function clangdFileCheckpointKey(queryIdentity, name, hash, command) {
  return keyOf(
    "scoped-clangd-file/3",
    CLANGD_CANDIDATE_PROJECTION,
    queryIdentity,
    name,
    hash,
    command ?? null,
  );
}

/** A candidate is a position inside one document. A position the frozen text
 * does not contain cannot be queried, so a payload carrying one was derived
 * from other text and is unusable as a whole: the anchors are as untrustworthy
 * as the stray coordinate. */
export function documentCandidateViolations(candidates, pos) {
  const violations = [];
  for (const candidate of candidates ?? []) {
    try {
      pos.offset(candidate.line, candidate.character);
      pos.offset(candidate.line, candidate.character + (candidate.length ?? 1));
    } catch (error) {
      violations.push({
        line: candidate.line,
        character: candidate.character,
        kind: candidate.kind,
        reason: error.message,
      });
    }
  }
  return violations;
}

/** A compiler relation can select bytes in an included data artifact (such as
 * a numeric initializer list). Preserve that genuine target and its full text,
 * but do not fabricate a standalone C++ translation unit for classified data. */
export function clangdNavigationTarget(scope, location, relation, from) {
  if (scope.snapshot.files[location.file]?.kind !== "data") return scope.target(location, relation, from);
  if (!scope.target(location, "references", from)) return false;
  scope.boundaries.set(`${from}\0${relation}\0${location.file}`, {
    from,
    relation,
    file: location.file,
    reason: "included-data-not-a-translation-unit",
  });
  return true;
}

export function productionCleanTemplateMutexDiagnostic(name, text, diagnostic, compiled, compilerClean) {
  if (
    !compiled ||
    !compilerClean ||
    !name.endsWith(".hpp") ||
    diagnostic?.severity !== 1 ||
    diagnostic.code !== "ovl_no_viable_function_in_init" ||
    !/\btemplate\s*</u.test(text) ||
    !/^\s*std::mutex\s+_mutex\s*;/mu.test(text)
  )
    return false;
  const line = diagnostic.range?.start?.line;
  return (
    Number.isSafeInteger(line) &&
    /^\s*std::lock_guard<std::mutex>\s+\w+\(_mutex\)\s*;/u.test(text.split(/\r?\n/u)[line] ?? "")
  );
}

// URI decoding is independent of generated sources. Resolve mutable aliases
// and check delivery scope on every use, including a hit in this path cache.
export function clangdLocationPaths(workspace) {
  const paths = new Map();
  return (uri) => {
    let result = paths.get(uri);
    if (!result) {
      const absolute = fileURLToPath(uri);
      result = { absolute, relative: path.relative(workspace, absolute).split(path.sep).join("/") };
      if (paths.size >= 4096) paths.clear();
      paths.set(uri, result);
    }
    return result;
  };
}

// A checkpoint interns each native reference response; many tokens can point
// to that same immutable array. Keep its exact digest for each identity list.
export function clangdReferenceGroupIdentity(isolated) {
  const byResponse = new WeakMap();
  return (identities, values) => {
    if (!isolated && identities.length) return keyOf(identities);
    if (!Array.isArray(values) || !values.length)
      return isolated ? keyOf(CLANGD_FILE_SESSION_POLICY, identities, values ?? []) : keyOf(values ?? []);
    let known = byResponse.get(values);
    if (!known) byResponse.set(values, (known = new Map()));
    const identity = isolated ? canonical(identities) : "";
    if (!known.has(identity))
      known.set(identity, isolated ? keyOf(CLANGD_FILE_SESSION_POLICY, identities, values) : keyOf(values));
    return known.get(identity);
  };
}

export async function runScopedClangd(options) {
  if (!options.config.options?.readerFeatures) return runScopedClangdCore(options);
  // Raw C++ checkpoints and reader caches share the same complete capture.
  // Every input seal is retained until its final full verification; pending
  // responses require a full input seal before becoming reusable raw pages.
  return withSemanticCheckpointTransaction(options.cache, () => runScopedClangdCore(options), {
    signal: options.config.signal,
  });
}

async function runScopedClangdCore({ cache, snapshot, selected, config, onProgress = () => {} }) {
  // Reject inconsistent scopes before materializing inputs or starting tools.
  const { seeds } = clangdAuthoredDomain({ selected, config, snapshot });
  if (
    config.scope?.targetContextPolicy !== undefined &&
    config.scope.targetContextPolicy !== "declaration-signatures/1"
  )
    throw Error("unknown clangd target context policy");
  if (config.algorithm !== CLANGD_INDEX_ABI || typeof config.toolVersion !== "string")
    throw Error("clangd requires a locked algorithm and tool version");
  if (config.queryDrivers?.some((driver) => !path.isAbsolute(driver) || /[,\s]/u.test(driver)))
    throw Error("clangd query drivers must be exact absolute compiler paths");
  const workspace = await realpath(await materializeSnapshot(snapshot, cache));
  const buildVersion = (await execute(await clangdBuildCommand(config), ["--version"])).stdout.split("\n")[0];
  const build = clangdBuildDirectory(await realpath(snapshot.cache ?? cache), snapshot, config, buildVersion);
  const command = config.command ?? defaultClangdCommand;
  const tool = (await execute(command, ["--version"])).stdout.trim();
  const commandHash = digest(await readFile(command));
  if (config.sha256 && config.sha256 !== commandHash)
    throw Error("clangd executable differs from locked digest");
  if (/^clangd version (\S+)/mu.exec(tool)?.[1] !== config.toolVersion)
    throw Error("clangd version differs from lock");
  const nativeToolchain = await prepareNativeClangdToolchain(config);
  const {
    commands,
    bazelInputs,
    contextInputs = [],
    generatedInputs = new Map(),
  } = await prepareClangdWorkspace(workspace, build, config, snapshot, buildVersion);
  const headers = frozenHeaderEntries(config, snapshot);
  const localSnapshot = {
    ...snapshot,
    files: { ...snapshot.files },
    externalLocations: {
      ...snapshot.externalLocations,
      ...Object.fromEntries(headers.map(([destination, name]) => [path.join(build, destination), name])),
    },
  };
  const scopeConfiguration = clangdSemanticScope(config.scope);
  const generatedFrom = { ...(scopeConfiguration.generatedFrom ?? {}) };
  const scope = new SemanticScope(localSnapshot, seeds, {
    ...scopeConfiguration,
    generatedFrom,
  });
  const store = new ContentStore(cache),
    loaded = {},
    generatedFiles = {},
    generatedSeals = [],
    positions = new Map();
  const fileUri = (name) =>
    pathToFileURL(
      localSnapshot.files[name]?.generatedPath ?? clangdDocumentPath(name, workspace, build, headers),
    ).href;
  async function load(name) {
    if (loaded[name]) return loaded[name];
    const bytes = await store.get(localSnapshot.files[name].hash);
    if (!bytes) throw Error(`missing frozen source: ${name}`);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    positions.set(name, new SourcePositions(text));
    return (loaded[name] = {
      text,
      hash: localSnapshot.files[name].hash,
      language: localSnapshot.files[name].language,
    });
  }
  async function generated(absolute) {
    if (
      bazelInputs &&
      /\.pb\.(?:h|cc)$/u.test(absolute) &&
      bazelInputs.externalGeneratedFiles.has(await realpath(absolute))
    )
      return null;
    const source = await readClangdGeneratedSource({ build, absolute, snapshot });
    if (!source) return null;
    const { bytes, origin, name } = source;
    // A dependency's generated artifact must not enter the CAS before its
    // origin passes the delivery policy. Compiler resolution still sees it.
    if (
      scope.deliveryPolicy !== "frozen-targets" &&
      !semanticFileInScope(snapshot, origin, scopeConfiguration, scope.ownership)
    ) {
      scope.admit(origin, "generated-origin");
      return null;
    }
    const hash = await store.put(bytes);
    if (generatedInputs.has(absolute)) {
      if (hash !== generatedInputs.get(absolute))
        throw Error("generated input changed before capture: " + absolute);
    } else if (!generatedFiles[name]) generatedSeals.push(await sealInputs([[absolute, hash]]));
    generatedFrom[name] = origin;
    localSnapshot.files[name] = {
      hash,
      bytes: bytes.length,
      language: "cpp",
      role: snapshot.files[origin].role,
      generatedPath: absolute,
    };
    localSnapshot.externalLocations[absolute] = name;
    generatedFiles[name] = {
      hash,
      source: origin,
      sourceHash: snapshot.files[origin].hash,
      generator: config.protocVersion,
    };
    return name;
  }
  const locationPaths = clangdLocationPaths(workspace);
  async function locate(value) {
    const uri = value?.targetUri ?? value?.uri,
      range = value?.targetSelectionRange ?? value?.range;
    if (!uri?.startsWith("file:") || !range) return null;
    const { absolute, relative } = locationPaths(uri);
    let name = localSnapshot.externalLocations[absolute] ?? relative;
    if (bazelInputs && !localSnapshot.files[name] && absolute.startsWith(build + path.sep)) {
      const physical = await realpath(absolute);
      const alias = path.relative(path.join(build, "source"), physical).split(path.sep).join("/");
      if (snapshot.files[alias] && digest(await readFile(physical)) === snapshot.files[alias].hash) {
        name = alias;
        localSnapshot.externalLocations[absolute] = alias;
      }
    }
    if (!localSnapshot.files[name]) name = (await generated(absolute)) ?? name;
    if (!localSnapshot.files[name]) {
      scope.admit(name, "compiler-location");
      return null;
    }
    if (
      scope.deliveryPolicy !== "frozen-targets" &&
      !semanticFileInScope(localSnapshot, name, scopeConfiguration, scope.ownership)
    ) {
      scope.admit(name, "compiler-location");
      return null;
    }
    if (!loaded[name]) await load(name);
    const location = frozenFileLocation(name, range, localSnapshot, loaded);
    if (!location) throw Error(`invalid compiler coordinate: ${JSON.stringify(value)}`);
    return location;
  }
  const compiled = new Set(
    commands.map((entry) => path.relative(workspace, entry.file).split(path.sep).join("/")),
  );
  const first = seeds.find((name) => compiled.has(name));
  if (!first) throw Error("production compile database has no selected translation unit");
  const queryBarrier = clangdQueryBarrier(config);
  const frozenSession = frozenClangdSession(config);
  const serverArgs = (jobs, synchronous = queryBarrier.synchronous) => [
    "--background-index",
    "--pch-storage=memory",
    ...(nativeToolchain?.arguments ?? []),
    ...(config.queryDrivers?.length ? [`--query-driver=${config.queryDrivers.join(",")}`] : []),
    ...(synchronous ? queryBarrier.arguments : [`-j=${jobs}`]),
    ...(synchronous && frozenSession ? ["--frozen-session"] : []),
    "--clang-tidy=false",
    "--limit-references=0",
    "--limit-results=0",
    `--compile-commands-dir=${build}`,
  ];
  const isolatedFiles = config.querySessionPolicy === CLANGD_FILE_SESSION_POLICY;
  const referenceIdentity = clangdReferenceGroupIdentity(isolatedFiles);
  if (config.querySessionPolicy !== undefined && !isolatedFiles)
    throw Error("unknown clangd query session policy");
  // No silent transfer of opaque items to unrelated main-file ASTs. Only an
  // exact native variant with same-live-issuer traversal has a verified policy.
  if (isolatedFiles && config.options?.readerFeatures) isolatedClangdReaderContract(config);
  const serverOptions = {
    env: {
      XDG_CONFIG_HOME: clangdConfigHome(build),
      // A retained --sync worker has one foreground thread. Avoid holding
      // a large free arena per transient thread across successive ASTs.
      ...(frozenSession && process.platform === "linux" && !process.env.MALLOC_ARENA_MAX
        ? { MALLOC_ARENA_MAX: "2" }
        : {}),
    },
  };
  let primary, standardLibraryDirectory;
  const clients = [];
  const symbols = new Map(),
    hovers = new Map(),
    occurrences = new Map(),
    compilation = {},
    rawReferences = new Map(),
    referenceGroups = new Map();
  const globalConfigFile = path.join(clangdConfigHome(build), "clangd", "config.yaml");
  const globalConfig = await readFile(globalConfigFile, "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const queryIdentity = clangdRawQueryContext({
    namespace: frozenSession ? "scoped-clangd-raw/6-frozen-session" : queryBarrier.namespace,
    snapshot: snapshot.digest,
    commands,
    tool,
    executableHash: commandHash,
    globalConfig,
    nativeToolchain: bazelInputs
      ? keyOf(nativeToolchain?.identity ?? null, bazelInputs.identity)
      : (nativeToolchain?.identity ?? null),
  });
  const nativeDatabaseFile = path.join(build, "compile_commands.json"),
    nativeDatabaseBytes = await readFile(nativeDatabaseFile);
  if (keyOf(JSON.parse(nativeDatabaseBytes)) !== keyOf(commands))
    throw Error("clangd database differs from prepared frozen compilation context");
  const verifyNativeDatabase = await sealInputs([
    [nativeDatabaseFile, digest(nativeDatabaseBytes)],
    ...contextInputs,
    ...generatedInputs,
    [command, commandHash],
    [globalConfigFile, globalConfig === null ? null : digest(globalConfig)],
  ]);
  const capture = semanticCheckpointTransaction();
  if (capture && nativeToolchain) capture.verifiers.add(nativeToolchain.verify);
  if (capture && bazelInputs) capture.verifiers.add(bazelInputs.verify);
  // clangd sees the production database, including generated inputs outside
  // the positions reached by queries. Bind those bytes before its first AST,
  // so completed raw pages can survive a later scheduling/budget failure.
  for (const absolute of clangdGeneratedReaderPaths({
    build,
    commands,
    declaredOutputs: generatedProtoOutputs(config, snapshot),
  }))
    await generated(absolute);
  const verifySources = await sealInputs(
    Object.keys(localSnapshot.files)
      .filter((name) => !generatedFiles[name])
      .map((name) => [fileURLToPath(fileUri(name)), localSnapshot.files[name].hash]),
  );
  const verifySnapshot = () => auditSnapshot(snapshot, workspace);
  if (capture) capture.verifiers.add(verifySnapshot);
  const verifyNativeContext = async (options) => {
    await verifySources(options);
    await verifyNativeDatabase(options);
    if (!capture) await bazelInputs?.verify(options);
    if (capture) {
      if (capture.failed) throw capture.failed;
    } else {
      for (const verify of generatedSeals) await verify(options);
      await nativeToolchain?.verify(options);
    }
  };
  const commandByFile = new Map(
    commands
      .filter((entry) => typeof entry.file === "string")
      .map((entry) => [path.resolve(entry.file), entry]),
  );
  const compilerChecks = new Map();
  const productionCompilerClean = (command) => {
    if (!command?.command || !command?.directory) return Promise.resolve(false);
    const key = keyOf(command.directory, command.command);
    if (!compilerChecks.has(key))
      compilerChecks.set(
        key,
        (async () => {
          const syntax = command.command.replace(/ -o (?:"[^"]+"|\S+) -c /u, " -fsyntax-only ");
          if (syntax === command.command) return false;
          try {
            await executeShell(syntax, {
              cwd: command.directory,
              timeout: 120000,
              maxBuffer: 8 * 1024 * 1024,
            });
            return true;
          } catch {
            return false;
          }
        })(),
      );
    return compilerChecks.get(key);
  };
  const contexts = new Map(),
    opened = new Map([[primary, new Set()]]);
  const request = async (client, method, args, file, timeout = 60000, retries = 0) => {
    for (let attempt = 0; ; attempt++) {
      scope.charge("requests", 1, file);
      try {
        return await client.request(method, args, timeout);
      } catch (error) {
        if (attempt < retries && /(?:超时|timed?\s*out)/iu.test(error.message ?? "")) continue;
        throw withDiagnosticContext(error, {
          stage: "verify",
          backend: "clangd",
          file,
          code: "LSP_QUERY",
          method,
        });
      }
    }
  };
  async function open(client, name) {
    await load(name);
    if (client instanceof ClangdFileSession) return client.open(name);
    const documents = opened.get(client);
    if (documents.has(name)) return;
    client.notify("textDocument/didOpen", {
      textDocument: {
        uri: fileUri(name),
        languageId: name.endsWith(".c") ? "c" : "cpp",
        version: 1,
        text: loaded[name].text,
      },
    });
    documents.add(name);
  }
  async function checkpoint(name, legend, client) {
    if (contexts.has(name)) return contexts.get(name);
    // A checkpoint is only meaningful against the frozen text, which every
    // validation below measures candidates against.
    if (!loaded[name]) await load(name);
    const document =
      localSnapshot.files[name]?.generatedPath ?? clangdDocumentPath(name, workspace, build, headers);
    const key = clangdFileCheckpointKey(
      queryIdentity,
      name,
      localSnapshot.files[name].hash,
      commandByFile.get(path.resolve(document)),
    );
    const filename = path.join(cache, "clangd-scoped-checkpoints", key + ".json");
    let saved,
      dirty = false;
    try {
      const ref = JSON.parse(await readSemanticCheckpoint(filename, "utf8"));
      if (ref.key === key) saved = await readClangdScopedCheckpoint(store, ref.digest);
    } catch {
      /* Exact raw results are a cache only. */
    }
    if (
      saved?.version !== 1 ||
      saved.compilation?.status !== "parsed" ||
      !Array.isArray(saved.compilation.diagnostics)
    )
      saved = null;
    if (saved) {
      const violations = documentCandidateViolations(saved.candidates, positions.get(name));
      if (violations.length) {
        console.error(
          `[clangd] discarding the cached checkpoint for ${name}: ` +
            `${violations.length} of ${saved.candidates.length} candidates lie outside the frozen document, ` +
            `e.g. ${JSON.stringify(violations[0])}`,
        );
        saved = null;
      }
    }
    if (!saved) {
      dirty = true;
      await open(client, name);
      const uri = fileUri(name);
      const data = await request(
        client,
        "textDocument/semanticTokens/full",
        { textDocument: { uri } },
        name,
        120000,
      );
      const ast = await request(client, "textDocument/ast", { textDocument: { uri } }, name, 120000);
      const diagnostic = await client.waitDiagnostics(uri, 1, 120000);
      const reportedErrors = diagnostic?.diagnostics?.filter((item) => item.severity === 1) ?? [];
      const waivedDiagnostics = reportedErrors.filter((item) =>
        guardedSelfIncludePreambleDiagnostic(name, loaded[name].text, item, compiled.has(name)),
      );
      const remainingErrors = reportedErrors.filter((item) => !waivedDiagnostics.includes(item));
      if (
        remainingErrors.length &&
        remainingErrors.every((item) =>
          productionCleanTemplateMutexDiagnostic(name, loaded[name].text, item, compiled.has(name), true),
        ) &&
        (await productionCompilerClean(commandByFile.get(path.resolve(document))))
      )
        waivedDiagnostics.push(...remainingErrors);
      const errors = reportedErrors.filter((item) => !waivedDiagnostics.includes(item));
      const check = {
        status: !diagnostic ? "unverified" : errors.length ? "partial" : "parsed",
        context: compiled.has(name) ? "compile-database" : "inferred-header",
        diagnostics: diagnostic?.diagnostics,
        errors,
        ...(waivedDiagnostics.length
          ? {
              waivedDiagnostics,
              waiver: waivedDiagnostics.some((item) => item.code === "ovl_no_viable_function_in_init")
                ? "production-compiler-clean-template-mutex"
                : "guarded-self-include-main-file",
            }
          : {}),
      };
      if (check.status !== "parsed")
        await validateSemanticOutput(
          cache,
          {
            backend: "clangd",
            compiled: [name],
            diagnostics: [],
            compilation: { [name]: check },
          },
          { snapshot: snapshot.digest, request: queryIdentity, buildContext: name },
        );
      // The AST answer describes the whole translation unit, so its tree also
      // carries nodes from headers this document includes and their coordinates
      // describe those other files. A position the frozen document does not
      // contain can only be one of those nodes: it is not a place this document
      // answers at, so it is dropped instead of queried.
      const documentPositions = positions.get(name);
      const astPositions = astHoverCandidates(ast);
      const documentAst = [],
        includedAst = [];
      for (const position of astPositions) {
        let insideDocument = true;
        try {
          documentPositions.offset(position.line, position.character);
          documentPositions.offset(position.line, position.character + position.length);
        } catch {
          insideDocument = false;
        }
        (insideDocument ? documentAst : includedAst).push(position);
      }
      if (includedAst.length)
        console.error(
          `[clangd] ${name}: dropping ${includedAst.length} of ${astPositions.length} AST candidates ` +
            `that lie in an included header, e.g. ${JSON.stringify(includedAst[0])}`,
        );
      const candidates = [
        ...new Map(
          [
            ...documentAst,
            ...semanticCandidates(data?.data, legend),
            ...(await compilerLexicalCandidates({
              cache,
              file: fileURLToPath(uri),
              text: loaded[name].text,
              language: name.endsWith(".c") ? "c" : "cpp",
              config: config.lexical,
            })),
          ].map((position) => [`${position.line}:${position.character}`, position]),
        ).values(),
      ];
      // The kept AST positions were bounded to this document, and the other two
      // sources derive their coordinates from it, so a violation left here is a
      // real defect: reporting it names the file instead of failing later inside
      // the query pool.
      const violations = documentCandidateViolations(candidates, documentPositions);
      if (violations.length)
        throw Error(
          `clangd derived ${violations.length} candidates outside ${name}: ${JSON.stringify(violations.slice(0, 3))}`,
        );
      saved = { version: 1, compilation: check, ast, candidates, responses: {}, referenceGroups: {} };
    }
    const context = { key, filename, saved, dirty, dirtyResponses: new Set(), dirtyReferences: new Set() };
    saved.referenceGroups ??= {};
    contexts.set(name, context);
    return context;
  }
  const save = async (context) => {
    if (!context.dirty) return;
    // Commit only responses from the context authenticated in the cache key.
    // This seals private build inputs, not later edits in the live docs tree.
    await verifyNativeContext();
    const { key, filename, saved } = context;
    context.writer ??= createClangdScopedCheckpointWriter(store, saved);
    const digest = await context.writer.save(saved.responses, saved.referenceGroups, {
      responses: context.dirtyResponses,
      references: context.dirtyReferences,
    });
    await writeSemanticCheckpoint(filename, JSON.stringify({ key, digest }), { completedRaw: true });
    context.dirty = false;
    context.dirtyResponses.clear();
    context.dirtyReferences.clear();
  };
  let readerCapture;
  try {
    const initializeParams = {
      processId: null,
      rootUri: pathToFileURL(workspace).href,
      capabilities: {
        window: { workDoneProgress: true },
        textDocument: {
          ...(isolatedFiles && config.options?.readerFeatures
            ? { documentSymbol: { hierarchicalDocumentSymbolSupport: true } }
            : {}),
          hover: { contentFormat: ["markdown"] },
          semanticTokens: {
            requests: { full: true },
            tokenTypes: [],
            tokenModifiers: [],
            formats: ["relative"],
          },
        },
      },
    };
    const initialize = (client) => client.initialize(initializeParams, 60000);
    const initializationContext = {
      queryIdentity,
      executableHash: commandHash,
      arguments: serverArgs(clangdIndexJobs(config)),
      params: initializeParams,
    };
    let init = isolatedFiles
      ? await readClangdInitialization({ cache, store, context: initializationContext })
      : null;
    console.error(
      "[clangd:initialization] " +
        JSON.stringify({
          hit: !!init,
          isolatedFiles,
          languageServerStarts: init ? 0 : 1,
          reason: init ? "sealed-native-handshake" : "missing-or-invalid-handshake",
        }),
    );
    if (!init) {
      primary = startLanguageServer(command, serverArgs(clangdIndexJobs(config)), serverOptions);
      clients.push(primary);
      opened.set(primary, new Set());
      init = await initialize(primary);
      if (isolatedFiles) {
        await saveClangdInitialization({ cache, store, context: initializationContext, result: init });
        await primary.close();
        clients.splice(clients.indexOf(primary), 1);
        opened.delete(primary);
        primary = undefined;
      }
    }
    const legend = init.capabilities.semanticTokensProvider?.legend?.tokenTypes;
    if (!legend?.length) throw Error("clangd omitted semantic token legend");
    // One foreground document is sufficient to activate clangd and prove the
    // production compile database. Opening every seed here schedules a second
    // foreground AST build for the whole document set while the background
    // index is already parsing the same commands. Files are opened on demand
    // by checkpoint() below, where diagnostics and query results are consumed.
    if (!isolatedFiles) {
      await open(primary, first);
      await request(
        primary,
        "textDocument/documentSymbol",
        { textDocument: { uri: fileUri(first) } },
        first,
        120000,
      );
      onProgress({ file: "[production background index]", symbols: 0 });
      await primary.waitIdle(config.indexTimeoutMs ?? 1200000);
    }
    const serverLanes = clangdServerLanes(config);
    const secondaryJobs = Math.max(1, Math.ceil(clangdIndexJobs(config) / serverLanes));
    const secondaries = await Promise.all(
      Array.from({ length: isolatedFiles ? 0 : serverLanes - 1 }, async () => {
        const client = startLanguageServer(command, serverArgs(secondaryJobs), serverOptions);
        clients.push(client);
        opened.set(client, new Set());
        const secondary = await initialize(client);
        if (
          JSON.stringify(secondary.capabilities.semanticTokensProvider?.legend?.tokenTypes) !==
          JSON.stringify(legend)
        )
          throw Error("clangd query servers returned different semantic token legends");
        await client.waitIdle(config.queryServerIndexTimeoutMs ?? 300000);
        return client;
      }),
    );
    // Promise completion order is irrelevant, but a stable pool order keeps
    // file-to-server assignment deterministic in traces.
    clients.splice(1, clients.length - 1, ...secondaries);
    const fileLanes = clangdFileLanes(config, isolatedFiles);
    const queryLanes = clangdQueryLanes(config);
    const pipelinePositions = queryBarrier.nativeIndex && config.queryLanes === undefined;
    // Count queued positions against the same shared budget as active ones.
    const withQuerySlot = createSharedLimiter(isolatedFiles ? Math.max(queryLanes, fileLanes) : queryLanes);
    const semanticTimeout = config.queryTimeoutMs ?? 120000;
    const supportsRelation = (method) => {
      const capability = init.capabilities[`${method}Provider`];
      return capability !== false && (method === "references" || Boolean(capability));
    };
    // A --sync server cannot start a second AST operation until the previous
    // response has been written. Queue the independent part of one position
    // before waiting for replies, preserving the exact issue order. Reference
    // admission still needs the resolved declaration locations below.
    const direct = Object.entries(relationMethods).filter(
      ([action, method]) => action !== "references" && supportsRelation(method),
    );
    const partial = direct.filter(([action]) => action !== "implementations");
    const readPosition = async (client, params, name, expand) => {
      const ask = (method) => request(client, `textDocument/${method}`, params, name, semanticTimeout, 1);
      const relations = {},
        capabilities = {};
      let hover, information;
      if (pipelinePositions) {
        const methods = expand ? direct : partial;
        const answers = await Promise.allSettled([
          ask("hover"),
          ask("symbolInfo"),
          ...methods.map(([, method]) => ask(method)),
        ]);
        for (const answer of answers) if (answer.status === "rejected") throw answer.reason;
        hover = answers[0].value;
        information = answers[1].value ?? [];
        for (const [i, [action]] of methods.entries()) {
          relations[action] = answers[i + 2].value;
          capabilities[action] = "available";
        }
      } else {
        hover = await ask("hover");
        information = (await ask("symbolInfo")) ?? [];
      }
      const identities = [...new Set(information.map((x) => x.usr).filter(Boolean))].sort();
      return { hover, information, identities, relations, capabilities };
    };
    let queryIndexPreparation;
    const warmIndex = async (name, configHome) => {
      // This process only warms clangd's shared disk index; every query
      // session still applies the declared barrier before it answers. A
      // `--sync` bootstrap indexed the whole compile database on one core.
      const client = startLanguageServer(
        command,
        serverArgs(clangdIndexJobs(config), false),
        configHome ? { env: { XDG_CONFIG_HOME: configHome } } : serverOptions,
      );
      clients.push(client);
      opened.set(client, new Set());
      try {
        const initialized = await initialize(client);
        if (keyOf(initialized.capabilities) !== keyOf(init.capabilities))
          throw Error("clangd index preparation changed native negotiated capabilities");
        await open(client, name);
        await request(
          client,
          "textDocument/documentSymbol",
          { textDocument: { uri: fileUri(name) } },
          name,
          120000,
        );
        onProgress({
          file: configHome ? "[initial translation unit]" : "[production background index]",
          symbols: 0,
        });
        // Both warmup processes run asynchronously. Let indexing finish before
        // the native sync RPC, which has its own 60 second server-side limit.
        await client.waitIdle(config.indexTimeoutMs ?? 1200000);
        if (queryBarrier.nativeIndex) {
          const result = await request(client, "sync", null, name, 60000);
          if (result !== null) throw Error("unexpected clangd index preparation barrier response");
        }
      } finally {
        await client.close();
        opened.delete(client);
        const index = clients.indexOf(client);
        if (index >= 0) clients.splice(index, 1);
      }
    };
    const warmInitialUnit = async () => {
      // clangd 17 shuffles translation units. An unsuccessful first unit can
      // mark every common header HadErrors, then repeatedly rebuild and write
      // those shards for unrelated units. Give one authored implementation
      // the first pass on a cold CMake database. Keep the real command and
      // all existing configuration. No answers or diagnostics from this
      // transient server are used by the collector.
      if (
        !queryBarrier.nativeIndex ||
        config.buildSystem !== "cmake" ||
        config.toolVersion !== "17.0.3" ||
        seeds.length <= clangdIndexJobs(config)
      )
        return;
      const name = seeds.find((file) => compiled.has(file) && /\.(?:cpp|cc|cxx)$/u.test(file));
      if (!name) return;
      const entries = await readdir(path.join(build, ".cache", "clangd", "index")).catch((error) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      if (entries.some((file) => file.endsWith(".idx"))) return;
      const home = await mkdtemp(path.join(tmpdir(), "airi-clangd-"));
      try {
        const file = fileURLToPath(fileUri(name)).replace(/[.*+?^$()|[\]{}\\]/gu, "\\$&");
        const contents =
          (globalConfig ? globalConfig + "\n---\n" : "") +
          "If:\n  PathExclude: " +
          JSON.stringify(file) +
          "\nIndex:\n  Background: Skip\n";
        await mkdir(path.join(home, "clangd"));
        await writeFile(path.join(home, "clangd", "config.yaml"), contents);
        await warmIndex(name, home);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    };
    const prepareQueryIndex = () => {
      if (!isolatedFiles) return;
      // Always run the complete production index with the original configuration
      // before admitting a query. Complete checkpoint replay needs neither pass.
      queryIndexPreparation ??= (async () => {
        await warmInitialUnit();
        await warmIndex(first);
        // A fresh directory is the snapshot boundary. Only this collection's
        // query processes see it, and complete checkpoint hits allocate none.
        if (
          frozenSession &&
          config.nativeToolchain.variant === CLANGD17_FROZEN_VARIANT &&
          fileLanes > 1 &&
          seeds.length > 1
        )
          standardLibraryDirectory = await mkdtemp(path.join(tmpdir(), "airi-clangd-stdlib-"));
      })();
      return queryIndexPreparation;
    };
    // One pool per sealed snapshot and CDB. Never lend a process to a new
    // main file until the previous scheduler and dynamic index are gone.
    const idleServers = [];
    const retire = async (client, uri) => {
      client.notify("textDocument/didClose", { textDocument: { uri } });
      const result = await client.request("sync", null, 60000);
      if (result !== null) throw Error("unexpected clangd foreground retirement response");
      idleServers.push(client);
    };
    const createFileSession = async (name, hierarchyItemPolicy) => {
      await load(name);
      let indexing, reused;
      const onProgress = ({ token, value }) => {
        if (token !== "backgroundIndexProgress") return;
        if (value.kind === "begin") indexing = true;
        if (value.kind === "end" && indexing) indexing = false;
      };
      return new ClangdFileSession({
        name,
        uri: fileUri(name),
        text: loaded[name].text,
        hierarchyItemPolicy,
        retire: frozenSession ? retire : undefined,
        create: async () => {
          await prepareQueryIndex();
          if (idleServers.length) {
            reused = true;
            return idleServers.pop();
          }
          const client = startLanguageServer(command, serverArgs(secondaryJobs), {
            ...serverOptions,
            env: { ...serverOptions.env, AIRI_CLANGD_FROZEN_STDLIB: standardLibraryDirectory ?? "" },
            requestHandlers: {
              // In --sync mode clangd can send create during didOpen, then
              // process our reply only after returning documentSymbol. The
              // matching begin/end may consequently arrive in a later frame.
              "window/workDoneProgress/create": ({ token }) => {
                if (token === "backgroundIndexProgress") indexing = true;
                return null;
              },
            },
            notificationHandlers: { "$/progress": onProgress },
          });
          if (frozenSession) clients.push(client);
          return client;
        },
        prepare: async (client, file) => {
          if (!reused) {
            const initialized = await initialize(client);
            if (keyOf(initialized.capabilities) !== keyOf(init.capabilities))
              throw Error("isolated clangd server returned different native capabilities");
          }
          indexing = undefined;
          client.notify("textDocument/didOpen", {
            textDocument: {
              uri: file.uri,
              languageId: file.name.endsWith(".c") ? "c" : "cpp",
              version: 1,
              text: file.text,
            },
          });
          await request(
            client,
            "textDocument/documentSymbol",
            { textDocument: { uri: file.uri } },
            name,
            120000,
          );
          // Only a fresh single-file server can attribute this progress cycle
          // to our open. Its end lets us issue sync sooner. The native RPC
          // still drains the CDB, AST and index queues before any query.
          const timeout = config.queryServerIndexTimeoutMs ?? 300000;
          if (!reused) {
            if (queryBarrier.nativeIndex && indexing !== undefined)
              await client.waitReady(() => !indexing, timeout);
            else await client.waitIdle(timeout);
          }
          if (queryBarrier.nativeIndex) {
            const result = await request(client, "sync", null, name, 60000);
            if (result !== null) throw Error("unexpected clangd native index barrier response");
          }
        },
      });
    };
    const processTask = async (task, queryClients) => {
      const { name, full, targets } = task;
      await load(name);
      const context = await checkpoint(name, legend, queryClients[0]),
        { saved } = context;
      const pos = positions.get(name),
        uri = fileUri(name);
      const byteRange = (range) => [
        pos.offset(range.start.line, range.start.character),
        pos.offset(range.end.line, range.end.character),
      ];
      const indexedContexts = indexClangdContexts(saved.ast, byteRange, {
        declarationSignatures: !full && config.scope?.targetContextPolicy === "declaration-signatures/1",
      });
      const targetContexts = full
        ? [{ ranges: [[0, Buffer.byteLength(loaded[name].text)]], signatureOnly: false }]
        : targets.map((target) => {
            const context = indexedContexts(target.start);
            // A compiler location without an AST declaration (e.g. a macro) still has an exact token.
            return context.ranges.length
              ? context
              : { ranges: [[target.start, Math.max(target.end, target.start + 1)]], signatureOnly: false };
          });
      const ranges = mergeRanges(targetContexts.flatMap((context) => context.ranges));
      scope.cover(name, ranges);
      compilation[name] = saved.compilation;
      const candidates = saved.candidates.filter((candidate) => {
        const start = pos.offset(candidate.line, candidate.character);
        return ranges.some(([a, b]) => a <= start && start < b) && scope.candidate(name, start);
      });
      const withQueryClient = createLeastBusyClientPool(queryClients);
      // The sync issuer drains RPCs in stream order. Keep one more position
      // ready while we resolve the preceding reply's locations and references.
      const fileQueryLanes = pipelinePositions
        ? Math.min(queryLanes, 2)
        : clangdFileQueryConcurrency({
            queryLanes,
            queryClients: queryClients.length,
            clients: clients.length,
            synchronous: queryBarrier.synchronous,
          });
      // A 512-candidate checkpoint page bounds lost work after interruption,
      // while workers inside the page continuously pull the next candidate.
      for (let at = 0; at < candidates.length; at += 512) {
        await mapPool(candidates.slice(at, at + 512), fileQueryLanes, (candidate) =>
          withQuerySlot(() =>
            withQueryClient(async (client) => {
              const params = {
                textDocument: { uri },
                position: { line: candidate.line, character: candidate.character },
              };
              const start = pos.offset(candidate.line, candidate.character);
              const expand = allowClangdAssociatedContextExpansion({
                full,
                ownerDepth: scope.ownership.ownerOf(name).depth,
                contexts: targetContexts,
                offset: start,
              });
              const token = {
                file: name,
                start,
                end: pos.offset(candidate.line, candidate.character + candidate.length),
              };
              let raw = saved.responses[start];
              if (!raw) {
                await open(client, name);
                raw = await readPosition(client, params, name, expand);
                saved.responses[start] = raw;
                context.dirty = true;
                context.dirtyResponses.add(start);
              }
              let referencesAllowed = expand;
              // Raw checkpoints are shared across scope projections. Only query
              // missing answers; a signature-only visit must not cache fabricated
              // empty answers that would suppress a later function-body visit.
              for (const [action, method] of Object.entries(relationMethods)) {
                if (!expand && (action === "implementations" || action === "references")) continue;
                if (action === "references") {
                  const declarations = [
                    ...locationValues(raw.relations.definitions),
                    ...locationValues(raw.relations.declarations),
                  ];
                  const locations = await Promise.all(declarations.map(locate));
                  referencesAllowed = locations.some(
                    (location) => location && scope.ownership.ownerOf(location.file).depth === 0,
                  );
                  if (!referencesAllowed) continue;
                }
                if (Object.hasOwn(raw.relations, action) || raw.capabilities[action] === "unsupported")
                  continue;
                if (!supportsRelation(method)) {
                  raw.capabilities[action] = "unsupported";
                  context.dirty = true;
                  context.dirtyResponses.add(start);
                  continue;
                }
                await open(client, name);
                if (action === "references") {
                  // USR equality does not prove equivalent dynamic FileIndex
                  // overlays in different main-file sessions.
                  const symbolKey = clangdReferenceKey(raw.identities, `${name}:${start}`);
                  const key = isolatedFiles ? keyOf(CLANGD_FILE_SESSION_POLICY, name, symbolKey) : symbolKey;
                  if (!rawReferences.has(key))
                    rawReferences.set(
                      key,
                      request(
                        client,
                        "textDocument/references",
                        { ...params, context: { includeDeclaration: true } },
                        name,
                        semanticTimeout,
                        1,
                      ),
                    );
                  saved.referenceGroups[key] = await rawReferences.get(key);
                  context.dirtyReferences.add(key);
                  raw.relations[action] = { referenceKey: key };
                } else
                  raw.relations[action] = await request(
                    client,
                    `textDocument/${method}`,
                    params,
                    name,
                    semanticTimeout,
                    1,
                  );
                raw.capabilities[action] = "available";
                context.dirty = true;
                context.dirtyResponses.add(start);
              }
              const text = markdown(raw.hover?.contents);
              const hoverLocation = raw.hover?.range ? await locate({ uri, range: raw.hover.range }) : token;
              const hover = {
                ...(hoverLocation ?? token),
                queryOffset: start,
                context: queryIdentity,
                status: text.trim() ? "result" : "empty",
                ...(text.trim() ? { markdown: text } : {}),
              };
              hovers.set(`${name}:${start}`, hover);
              const symbol = {
                id: keyOf(CLANGD_QUERY_ABI, snapshot.digest, queryIdentity, name, start, token.end),
                name:
                  raw.information
                    .map((x) => x.name)
                    .filter(Boolean)
                    .join(" / ") || Buffer.from(loaded[name].text).subarray(start, token.end).toString(),
                identities: raw.identities,
                kind: candidate.kind,
                query: token,
                status: "partial",
                capabilities: raw.capabilities,
                relationStatus: {},
              };
              for (const action of Object.keys(relationMethods)) {
                if (
                  raw.capabilities[action] !== "unsupported" &&
                  ((!expand && action === "implementations") ||
                    (!referencesAllowed && action === "references"))
                ) {
                  symbol.capabilities = { ...symbol.capabilities, [action]: "available" };
                  symbol.relationStatus[action] = "out-of-scope";
                  symbol[action] = [];
                  scope.boundaries.set(`${name}\0${action}\0signature`, {
                    from: name,
                    relation: action,
                    file: name,
                    reason:
                      action === "implementations"
                        ? "indirect-dependency-signature-implementation"
                        : "external-symbol-global-references",
                  });
                  continue;
                }
                const values = raw.relations[action]?.referenceKey
                  ? saved.referenceGroups[raw.relations[action].referenceKey]
                  : raw.relations[action];
                const rawLocations = Array.isArray(values) ? values : values ? [values] : [];
                const status = (items) =>
                  raw.capabilities[action] === "unsupported"
                    ? "unsupported"
                    : items.length
                      ? "result"
                      : rawLocations.some((value) => !isTestSource(value.targetUri ?? value.uri ?? ""))
                        ? "out-of-scope"
                        : "queried-empty";
                if (action === "references") {
                  const groupId = `references:${referenceIdentity(raw.identities, values)}`;
                  // Share the filtered, delivered reference list before budgeting and
                  // retaining the position record, not after a multi-GiB projection.
                  if (!referenceGroups.has(groupId))
                    referenceGroups.set(
                      groupId,
                      (async () => {
                        const references = [];
                        for (const value of Array.isArray(values) ? values : values ? [values] : []) {
                          const location = await locate(value);
                          if (location && admitClangdScopedTarget(scope, location, action, name))
                            references.push(location);
                        }
                        const group = {
                          id: groupId,
                          name: "References",
                          kind: "reference-group",
                          status: "partial",
                          definitions: [],
                          references,
                          relationStatus: { references: status(references) },
                        };
                        scope.charge("semanticBytes", Buffer.byteLength(JSON.stringify(group)), name);
                        symbols.set(groupId, group);
                        return group;
                      })(),
                    );
                  await referenceGroups.get(groupId);
                  symbol.referenceSymbol = groupId;
                  symbol.relationStatus[action] = symbols.get(groupId).relationStatus.references;
                  continue;
                }
                symbol[action] = [];
                for (const value of Array.isArray(values) ? values : values ? [values] : []) {
                  const location = await locate(value);
                  if (location && admitClangdScopedTarget(scope, location, action, name, expand))
                    symbol[action].push(location);
                }
                symbol.relationStatus[action] = status(symbol[action]);
              }
              scope.charge(
                "semanticBytes",
                Buffer.byteLength(JSON.stringify(hover)) + Buffer.byteLength(JSON.stringify(symbol)),
                name,
              );
              if (
                !raw.identities.length &&
                !Object.keys(relationMethods).some((action) => symbol[action]?.length) &&
                !symbols.get(symbol.referenceSymbol)?.references.length
              )
                return;
              symbols.set(symbol.id, symbol);
              occurrences.set(symbol.id, { ...token, symbol: symbol.id, role: "reference" });
            }),
          ),
        );
        await save(context);
      }
      await save(context);
      onProgress({
        file: name,
        symbols: symbols.size,
        candidates: scope.totals.candidates,
        files: scope.delivered.size,
      });
      if (!isolatedFiles && !seeds.includes(name)) {
        for (const client of queryClients) {
          if (!opened.get(client).has(name)) continue;
          client.notify("textDocument/didClose", { textDocument: { uri } });
          opened.get(client).delete(name);
        }
      }
      // A complete raw checkpoint can contain thousands of hover and relation
      // responses. Keeping every decoded checkpoint in `contexts` made the
      // merger grow past V8's default heap even though each page was already
      // durable. A later scope revisit reloads only this file from its paged
      // checkpoint; final symbols/hovers remain in their compact maps above.
      contexts.delete(name);
    };
    const captureReader = async (createReaderSession) => {
      readerCapture = await collectClangdReaderFeatures({
        cache,
        session: isolatedFiles ? { capabilities: init.capabilities } : primary,
        configuration: { ...config, scope: { ...scopeConfiguration, generatedFrom } },
        snapshot: localSnapshot,
        selected: seeds.filter((name) => scope.ownership.ownerOf(name).depth === 0),
        fileUri,
        load,
        open: (name) => open(primary, name),
        beforeSave: checkpointInputSeal(verifyNativeContext),
        nativeContext: queryIdentity,
        toolDigest: nativeToolchain
          ? keyOf(tool, commandHash, commands, nativeToolchain.identity)
          : keyOf(tool, commandHash, commands),
        request: (method, params, file, timeout) => request(primary, method, params, file, timeout),
        ...(isolatedFiles
          ? {
              beforeReaderRequest: (_method, _params, name) => scope.charge("requests", 1, name),
              // Reader entries query one issuer at a time; prepare the next
              // fresh sessions on the same lane budget as scoped queries.
              // Include the live issuer in the retained process budget.
              readerLookahead: frozenSession ? fileLanes - 1 : fileLanes,
              createFileSession: createReaderSession,
            }
          : {}),
      });
    };
    const shareIssuer = isolatedFiles && queryBarrier.nativeIndex && config.options?.readerFeatures;
    if (shareIssuer) {
      // Reader lookahead already leases a fresh foreground per missing file.
      // Answer its full static seed on that AST before the reader takes over.
      // A replayed reader never asks for a lease; the ordinary loop below
      // drains those seeds and all discovered ranges just as before.
      const querying = new Set();
      let failedSeed;
      await captureReader(async (name) => {
        const session = await createFileSession(name, CLANGD_ISSUED_HIERARCHY_POLICY);
        const task = scope.claimSeed(name, querying);
        if (!task) return session;
        querying.add(name);
        try {
          await processTask(task, [session]);
          return session;
        } catch (error) {
          // A speculative issuer may be discarded by a later entry hit. Its
          // static task has actually been claimed, so its error is mandatory.
          failedSeed ??= { error };
          await session.close().catch(() => {});
          throw error;
        } finally {
          querying.delete(name);
        }
      });
      if (failedSeed) throw failedSeed.error;
    }
    if (isolatedFiles) {
      // New edges may extend a previously queried range. Reuse its exact
      // foreground until a different file needs that slot. Never lend the
      // live AST or its handles to a different main file.
      const continuations = new Map();
      const runIsolated = async (task) => {
        let session = continuations.get(task.name);
        if (session) continuations.delete(task.name);
        else {
          if (continuations.size) {
            const [oldest, evicted] = continuations.entries().next().value;
            continuations.delete(oldest);
            await evicted.close();
          }
          session = await createFileSession(task.name);
        }
        try {
          await processTask(task, [session]);
          if (frozenSession && !task.full) continuations.set(task.name, session);
        } finally {
          if (!continuations.has(task.name)) await session.close();
        }
      };
      // Lanes claim the next file as soon as their own task finishes. The
      // former batch barrier waited for the slowest file of every batch, so a
      // single large translation unit left the other lanes (and cores) idle.
      // A file that is still being queried is never claimed twice; targets
      // admitted into it wait for its checkpoint and are revisited afterwards.
      const busy = new Set();
      const waiters = [];
      let failure;
      const lane = async () => {
        while (!failure) {
          const task = scope.next(busy);
          if (!task) {
            if (!busy.size) return;
            await new Promise((resolve) => waiters.push(resolve));
            continue;
          }
          busy.add(task.name);
          try {
            await runIsolated(task);
          } catch (error) {
            failure ??= { error };
          } finally {
            busy.delete(task.name);
            for (const wake of waiters.splice(0)) wake();
          }
        }
      };
      await Promise.all(Array.from({ length: fileLanes }, lane));
      if (failure) throw failure.error;
      await Promise.all([...continuations.values()].map((session) => session.close()));
    } else
      while (true) {
        const tasks = [];
        for (let lane = 0; lane < fileLanes; lane++) {
          const task = scope.next();
          if (!task) break;
          tasks.push(task);
        }
        if (!tasks.length) break;
        const queryClientGroups = partitionQueryClients(clients, tasks.length);
        await Promise.all(tasks.map((task, index) => processTask(task, queryClientGroups[index])));
      }
    if (!shareIssuer && config.options?.readerFeatures)
      await captureReader((name) => createFileSession(name, CLANGD_ISSUED_HIERARCHY_POLICY));
  } finally {
    await Promise.allSettled(clients.map((client) => client.close()));
    if (standardLibraryDirectory) await rm(standardLibraryDirectory, { recursive: true, force: true });
  }
  if (!capture) await verifySnapshot();
  await verifyNativeContext({ full: true });
  const files = Object.fromEntries(
    [...scope.delivered]
      .sort()
      .map((name) => [name, { ...loaded[name], semanticScope: scope.metadata(name) }]),
  );
  // Menu capabilities must describe collected, server-proven methods. The old
  // definition/references-only summary hid genuine clangd declaration/type/
  // implementation tables (and all position hovers) from the cold reader.
  const provenActions = clangdCollectedCapabilities(symbols.values(), hovers.size > 0);
  const result = {
    backend: "clangd",
    projectionFormat: "position-relations/shared-references-1",
    toolVersion: tool,
    ...(nativeToolchain ? { nativeToolchain: nativeToolchain.metadata } : {}),
    querySessionPolicy: isolatedFiles ? CLANGD_FILE_SESSION_POLICY : "legacy-shared-dynamic-index/unverified",
    queryBarrierPolicy: config.queryBarrierPolicy ?? "protocol-quiet/unverified-preamble-order",
    toolDigest: nativeToolchain
      ? keyOf(tool, commands, commandHash, nativeToolchain.identity)
      : keyOf(tool, commands),
    files,
    generatedFiles,
    compiled: Object.keys(compilation).sort(),
    compilation,
    symbols: [...symbols.values()],
    occurrences: [...occurrences.values()],
    hovers: [...hovers.values()],
    closure: scope.report(),
    diagnostics: [],
    omitted: { external: scope.boundaries.size, query: 0 },
    capabilities: Object.fromEntries(
      ["c", "cpp", "c/c++"].map((language) => [language, { ...provenActions }]),
    ),
  };
  return readerCapture
    ? attachLspReaderDelivery(result, readerCapture.answers, readerCapture.sources)
    : result;
}
