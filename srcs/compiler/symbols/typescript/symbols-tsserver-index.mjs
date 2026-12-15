/** Build-time tsserver adapter: ASTs supply candidates; the real server validates projects and supplies answers. */
import ts from "typescript";
import { withDiagnosticContext } from "../../execution/diagnostics.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile, realpath } from "node:fs/promises";
import { readFileSync, realpathSync } from "node:fs";
import { digest, keyOf } from "../../storage/content-identity.mjs";
import { collectTypeScriptScope } from "../reader/symbols-position-scope.mjs";
import { isTestSource } from "../symbols-scope.mjs";
import { SourcePositions } from "../symbols-mapping.mjs";
import { openTsServer, tsServerToolIdentity } from "./symbols-tsserver.mjs";
import { TsServerAnswers } from "./symbols-tsserver-answers.mjs";
import { PositionQueryCache } from "../providers/symbols-query-cache.mjs";
import { sealInputs } from "../providers/symbols-input-seal.mjs";
import { collectTsReaderFeatures, tsReaderSource, TS_READER_ABI } from "./symbols-tsserver-reader.mjs";
import { TsReaderQueryCache } from "./symbols-tsserver-reader-cache.mjs";
import { tsServerPositionCacheIdentity } from "./symbols-tsserver-cache-identity.mjs";
import { configuredReaderLimits } from "../lsp/reader/symbols-lsp-reader-native.mjs";

export const TYPESCRIPT_VERSION = ts.version;

/** Node resolves the copied runtime alias, while tsserver reports its physical
 * snapshot path. Only actual files in the pinned tool's lib directory qualify. */
export async function typeScriptStandardLibrary(filename, libraryRoot) {
  if (!/^lib(?:\..+)?\.d\.ts$/u.test(path.basename(filename))) return false;
  return path.dirname(await realpath(filename)) === libraryRoot;
}

export async function indexTsServer(directory, names, configuration = {}, frozenSnapshot) {
  const {
    configFile,
    entryFiles,
    externalProject,
    packageInputs,
    requestTimeoutMs,
    scope,
    onRaw,
    cache,
    signal,
    expectedToolDigest,
    readerFeatures,
    ...overrides
  } = configuration;
  let fileNames = (entryFiles ?? names).filter(
    (name) => !isTestSource(name) && /\.(?:[cm]?[jt]sx?)$/i.test(name),
  );
  if (!fileNames.length) throw Error("no JavaScript/TypeScript source files");
  if (
    readerFeatures !== undefined &&
    readerFeatures !== false &&
    readerFeatures !== true &&
    (!readerFeatures || Array.isArray(readerFeatures) || typeof readerFeatures !== "object")
  )
    throw Error("invalid tsserver reader feature configuration");
  const readerPolicy = readerFeatures === true ? {} : readerFeatures;
  if (
    readerPolicy &&
    Object.keys(readerPolicy).some((name) => !["limits", "highlightOffsets"].includes(name))
  )
    throw Error("unknown tsserver reader feature configuration");
  if (signal?.aborted) throw signal.reason ?? Error("tsserver collection cancelled");
  const initialTool = await tsServerToolIdentity(expectedToolDigest);
  if (expectedToolDigest && initialTool.digest !== expectedToolDigest)
    throw Error("tsserver toolchain differs from frozen configuration");
  const configInputs = new Map(),
    runtimeFiles = new Map(),
    dependencies = [];
  const installedPath = packageInputs && path.join(packageInputs.modules, ".package-lock.json");
  const installed = installedPath && JSON.parse(await readFile(installedPath));
  const packageSource = (absolute) => {
    if (!packageInputs) return false;
    const physical = realpathSync(absolute);
    for (
      let folder = path.dirname(physical);
      folder.startsWith(packageInputs.modules + path.sep);
      folder = path.dirname(folder)
    ) {
      const name = "node_modules/" + path.relative(packageInputs.modules, folder).split(path.sep).join("/");
      const declared = packageInputs.packages[name],
        actual = installed.packages[name];
      if (!declared) continue;
      if (
        !declared.integrity ||
        declared.integrity !== actual?.integrity ||
        declared.version !== actual?.version
      )
        throw Error(`TypeScript install differs from the frozen package lock: ${name}`);
      for (const file of [physical, path.join(folder, "package.json")]) {
        if (runtimeFiles.has(file)) continue;
        const hash = digest(readFileSync(file));
        runtimeFiles.set(file, hash);
        dependencies.push([
          "node_modules/" + path.relative(packageInputs.modules, file).split(path.sep).join("/"),
          hash,
        ]);
      }
      return true;
    }
    return false;
  };
  const relativeName = (filename) => path.relative(directory, filename).split(path.sep).join("/");
  const readConfig = (filename) => {
    const absolute = path.resolve(filename),
      name = relativeName(absolute),
      text = ts.sys.readFile(absolute);
    if (text !== undefined && !frozenSnapshot?.files[name] && packageSource(absolute)) return text;
    if (name === ".." || name.startsWith("../") || path.isAbsolute(name)) {
      if (text === undefined && packageInputs) return text;
      throw Error(`TypeScript configuration escapes frozen project: ${absolute}`);
    }
    if (text !== undefined) {
      const hash = digest(readFileSync(absolute));
      if (frozenSnapshot && frozenSnapshot.files[name]?.hash !== hash)
        throw Error(`TypeScript configuration is not in the frozen inventory: ${name}`);
      configInputs.set(absolute, hash);
    } else {
      if (frozenSnapshot?.files[name]) throw Error(`TypeScript frozen configuration disappeared: ${name}`);
      configInputs.set(absolute, null);
    }
    return text;
  };
  let configured = {};
  const configuredProjects = new Map();
  let external;
  if (configFile) {
    const absolute = path.resolve(directory, configFile);
    if (absolute !== directory && !absolute.startsWith(directory + path.sep))
      throw Error("TypeScript configFile escapes the frozen project");
    const visiting = new Set();
    const visit = (filename) => {
      const resolved = path.resolve(filename);
      if (visiting.has(resolved)) throw Error(`cyclic TypeScript project reference: ${resolved}`);
      if (configuredProjects.has(resolved)) return;
      visiting.add(resolved);
      const loaded = ts.readConfigFile(resolved, readConfig);
      if (loaded.error) throw Error(ts.flattenDiagnosticMessageText(loaded.error.messageText, "\n"));
      const parsed = ts.parseJsonConfigFileContent(
        loaded.config,
        { ...ts.sys, readFile: readConfig },
        path.dirname(resolved),
        {},
        resolved,
      );
      if (parsed.errors.length)
        throw Error(
          parsed.errors.map((item) => ts.flattenDiagnosticMessageText(item.messageText, "\n")).join("\n"),
        );
      if (parsed.options.noResolve || parsed.options.noLib)
        throw Error("semantic navigation must resolve imports and standard types");
      configuredProjects.set(resolved, parsed);
      for (const ref of parsed.projectReferences ?? []) visit(ts.resolveProjectReferencePath(ref));
      visiting.delete(resolved);
    };
    visit(absolute);
    const included = new Set(
      [...configuredProjects.values()].flatMap((project) =>
        project.fileNames.map((name) => path.resolve(name)),
      ),
    );
    if (externalProject && !entryFiles) {
      fileNames = fileNames.filter((name) => included.has(path.resolve(directory, name)));
      if (!fileNames.length) throw Error("TypeScript configuration has no selected production sources");
    } else {
      const omitted = fileNames.filter((name) => !included.has(path.resolve(directory, name)));
      if (omitted.length)
        throw Error(`TypeScript project configuration omits frozen sources: ${omitted.join(", ")}`);
    }
    configured = configuredProjects.get(absolute).options;
    if (externalProject) {
      const parsed = configuredProjects.get(absolute);
      if (parsed.projectReferences?.length)
        throw Error("tsserver external projects require a standalone compiler configuration");
      external = { configFile, files: parsed.fileNames.map(relativeName) };
    }
    for (const [name, value] of Object.entries(overrides))
      if (JSON.stringify(value) !== JSON.stringify(configured[name]))
        throw Error(`tsserver configured project option ${name} must come from its frozen configFile`);
  }
  const options = configFile
    ? { ...configured, noEmit: true, ...overrides }
    : {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        allowJs: true,
        checkJs: true,
        noEmit: true,
        skipLibCheck: true,
        typeRoots: [],
        ...configured,
        ...overrides,
      };
  if (options.noResolve || options.noLib)
    throw Error("semantic navigation must resolve imports and standard types");
  const sources = new Map(),
    files = {};
  // The protocol accepts numeric compiler options. Reverse enum names can be
  // aliases the protocol does not recognize, such as Latest for ESNext.
  const inferredOptions = Object.fromEntries(
    Object.entries(options).filter(([name]) => name !== "configFilePath"),
  );
  const session = await openTsServer(directory, fileNames, {
    expectedToolDigest,
    compilerOptions: inferredOptions,
    externalProject: external,
    timeoutMs: requestTimeoutMs,
  });
  try {
    if (session.toolchain.digest !== initialTool.digest)
      throw Error("tsserver toolchain changed during project preparation");
    // Source redirects across project references are chosen by tsserver, not a
    // separate emit-oriented compiler Program with a synthetic root config.
    const libraryRoot = await realpath(path.dirname(initialTool.serverPath));
    if (packageInputs) readConfig(path.resolve(directory, packageInputs.name));
    for (const project of session.projects) {
      if (configFile && !configuredProjects.has(path.resolve(project.configFileName)))
        throw Error(`tsserver selected a different frozen configuration: ${project.configFileName}`);
      for (const filename of project.fileNames ?? []) {
        const absolute = path.resolve(filename);
        if (/\.[cm]?[jt]sx?$/iu.test(filename) && !sources.has(absolute)) {
          const relative = relativeName(absolute);
          const standardLibrary = await typeScriptStandardLibrary(absolute, libraryRoot);
          // Configured tests/context-only sources stay compiler inputs, not
          // semantic roots. Require them to be in the immutable inventory.
          if (!standardLibrary && !names.includes(relative) && !frozenSnapshot?.files[relative]) {
            if (packageSource(absolute)) continue;
            throw Error(`tsserver loaded source outside the frozen compiler context: ${filename}`);
          }
          const bytes = await readFile(absolute);
          const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
          const bom = text.startsWith("\ufeff") ? 3 : 0,
            compilerText = bom ? text.slice(1) : text;
          const source = ts.createSourceFile(absolute, compilerText, ts.ScriptTarget.Latest, true);
          const hash = digest(bytes);
          const name = standardLibrary ? `@dependencies/${hash}/${path.basename(absolute)}` : relative;
          if (!standardLibrary && frozenSnapshot && frozenSnapshot.files[name]?.hash !== hash)
            throw Error(`TypeScript frozen source changed: ${name}`);
          sources.set(absolute, { name, source, bom, positions: new SourcePositions(compilerText) });
          files[name] = {
            text,
            hash,
            language: /\.[cm]?jsx?$/iu.test(name) ? "javascript" : "typescript",
            ...(standardLibrary
              ? { origin: { kind: "typescript-standard-library", version: ts.version } }
              : {}),
          };
          dependencies.push([name, digest(bytes)]);
        }
      }
    }
    // Package metadata can redirect imports without changing any loaded source
    // bytes (e.g. both target files belong to the configured project). Include
    // it in both the query identity and the immutable-input seal.
    const packageDirectories = new Set([directory]);
    for (const absolute of sources.keys()) {
      if (!absolute.startsWith(directory + path.sep)) continue;
      let parent = path.dirname(absolute);
      while (parent === directory || parent.startsWith(directory + path.sep)) {
        packageDirectories.add(parent);
        if (parent === directory) break;
        parent = path.dirname(parent);
      }
    }
    for (const name of names)
      if (path.basename(name) === "package.json")
        packageDirectories.add(path.dirname(path.resolve(directory, name)));
    for (const parent of packageDirectories) readConfig(path.join(parent, "package.json"));
    if (fileNames.some((name) => !sources.has(path.resolve(directory, name))))
      throw Error("tsserver omitted a frozen production source from its project context");
    const diagnostics = [];
    const assertDiagnostics = (raw, label, command) => {
      if (!Array.isArray(raw)) throw Error(`tsserver omitted ${command}: ${label}`);
      const errors = raw.filter((item) => item.category === "error");
      if (errors.length) {
        throw new AggregateError(
          errors.map((item) =>
            withDiagnosticContext(Error(item.text ?? item.message), {
              backend: "tsserver",
              stage: "verify",
              code: String(item.code),
              file: label,
              line: item.start?.line,
              column: item.start?.offset,
            }),
          ),
          "TypeScript semantic analysis failed (actual tsserver diagnostics)",
        );
      }
    };
    for (const config of new Set(session.projects.map((project) => project.configFileName))) {
      const command = "compilerOptionsDiagnostics-full";
      const raw = await session.body(command, { projectFileName: config }, { signal });
      assertDiagnostics(raw, config, command);
      diagnostics.push({
        project: config.includes("inferredProject") ? "inferredProject" : path.relative(directory, config),
        command,
        diagnostics: raw,
      });
    }
    for (const name of fileNames)
      for (const command of ["syntacticDiagnosticsSync", "semanticDiagnosticsSync"]) {
        const raw = await session.body(command, { file: session.file(name) }, { signal });
        assertDiagnostics(raw, name, command);
        diagnostics.push({ file: name, command, diagnostics: raw });
      }
    const queryImplementation = await Promise.all(
      [
        "symbols/typescript/symbols-tsserver.mjs",
        ...(initialTool.engine
          ? ["symbols/typescript/tsserver-frozen.mjs", "symbols/typescript/tsserver-5.9.3.patch"]
          : []),
        "symbols/typescript/symbols-tsserver-answers.mjs",
        "symbols/typescript/symbols-tsserver-index.mjs",
        "symbols/typescript/symbols-tsserver-reader.mjs",
        "symbols/typescript/symbols-tsserver-reader-cache.mjs",
        "symbols/typescript/symbols-tsserver-cache-identity.mjs",
        "symbols/typescript/symbols-tsserver-frozen-paths.mjs",
        "symbols/providers/symbols-input-seal.mjs",
        "symbols/reader/symbols-position-scope.mjs",
      ].map(async (name) => [name, digest(await readFile(new URL("../../" + name, import.meta.url)))]),
    );
    const queryIdentity = tsServerPositionCacheIdentity({
      toolDigest: session.toolchain.digest,
      transportSha256: queryImplementation.find(
        ([name]) => name === "symbols/typescript/symbols-tsserver.mjs",
      )[1],
      dependencies,
      configFile,
      configInputs: [...configInputs].map(([name, hash]) => [path.relative(directory, name), hash]),
      inferredOptions,
      projects: [...configuredProjects].map(([filename, project]) => [
        path.relative(directory, filename),
        project.projectReferences?.map((ref) => ({ ...ref, path: path.relative(directory, ref.path) })),
      ]),
    });
    const queryCache = cache && new PositionQueryCache(cache, queryIdentity);
    for (const item of sources.values()) item.hash = files[item.name].hash;
    const verifyInputs = await sealInputs([
      ...[...sources].map(([name, item]) => [name, item.hash]),
      ...configInputs,
      ...runtimeFiles,
      ...initialTool.inputs.map(([name, hash]) => [
        path.join(path.dirname(initialTool.serverPath), name),
        hash,
      ]),
      [process.execPath, initialTool.node.sha256],
      ...queryImplementation.map(([name, hash]) => [
        fileURLToPath(new URL("../../" + name, import.meta.url)),
        hash,
      ]),
    ]);
    let readerAnswers;
    if (readerFeatures) {
      // Reader navigation targets and semantic roots are different domains.
      // Keep the complete authenticated target inventory for navto/hierarchy;
      // only names/seeds below schedule per-file semantic reader queries.
      const readerSources = new Map(
        [...sources].map(([absolute, item]) => [
          absolute,
          tsReaderSource(item.name, files[item.name].text, item.hash),
        ]),
      );
      const readerContext = keyOf(TS_READER_ABI, queryIdentity, scope ?? {}, readerPolicy);
      const readerCache =
        cache &&
        new TsReaderQueryCache(
          cache,
          keyOf("tsserver-reader-request-protocol/2", queryIdentity),
          session,
          readerSources,
          verifyInputs,
        );
      // Traversal/paging limits affect the normalized graph, not an identical
      // native command at the same sealed coordinate. Arguments key every RPC.
      try {
        // The scoped position collector owns session disposal. Collect before
        // it runs, with the exact same real configured project and input seal.
        readerAnswers = await collectTsReaderFeatures({
          session,
          sources: readerSources,
          names: scope?.seeds ?? fileNames,
          context: readerContext,
          beforeSave: verifyInputs,
          onRaw,
          signal,
          ...readerPolicy,
          limits: configuredReaderLimits(scope, readerPolicy.limits),
          ...(readerCache
            ? {
                request: (...args) => readerCache.request(...args),
                finishFile: (name) => readerCache.finishFile(name),
              }
            : {}),
        });
        if (readerCache) readerAnswers.cache = { ...readerCache.counters };
      } finally {
        await readerCache?.dispose();
      }
    }
    const service = new TsServerAnswers(session, sources, {
      onRaw,
      cache: queryCache,
      signal,
      beforeSave: verifyInputs,
    });
    const result = await collectTypeScriptScope({
      sources,
      files,
      dependencies,
      service,
      seeds: fileNames,
      configuration: scope,
      frozenSnapshot,
      toolDigest: session.toolchain.digest,
      finishFile: (name) => service.finishFile(name),
    });
    await verifyInputs({ full: true });
    if ((await tsServerToolIdentity(expectedToolDigest)).digest !== initialTool.digest)
      throw Error("tsserver toolchain changed during collection");
    result.serverContext = {
      version: session.toolchain.version,
      toolDigest: session.toolchain.digest,
      diagnostics,
      projects: session.projects.map((project) => ({
        configFile: project.configFileName.includes("inferredProject")
          ? "inferredProject"
          : path.relative(directory, project.configFileName).split(path.sep).join("/"),
        files: project.fileNames.map(
          (name) =>
            sources.get(path.resolve(name))?.name ?? path.relative(directory, name).split(path.sep).join("/"),
        ),
      })),
    };
    if (readerAnswers) {
      // Advanced native answers (including workspace symbols and linked inlay
      // parts) can point beyond position-scope closure. Deliver those exact
      // frozen files, but never pretend their unqueried positions are covered.
      const required = new Set(Object.keys(readerAnswers.files));
      const collectTargets = (value) => {
        if (Array.isArray(value)) {
          for (const item of value) collectTargets(item);
          return;
        }
        if (!value || typeof value !== "object") return;
        if (Object.hasOwn(value, "file")) required.add(value.file);
        for (const [name, item] of Object.entries(value)) if (name !== "file") collectTargets(item);
      };
      collectTargets(readerAnswers.files);
      collectTargets(readerAnswers.workspaceSymbols);
      collectTargets(readerAnswers.hierarchy);
      const sourceOnly = [];
      for (const name of [...required].sort()) {
        if (result.files[name]) continue;
        if (!files[name] || readerAnswers.sourceIdentities[name]?.hash !== files[name].hash)
          throw Error(`reader target is not an authenticated compiler input: ${name}`);
        const bytes = Buffer.byteLength(files[name].text);
        if (
          result.closure.limits.sourceBytes != null &&
          result.closure.totals.sourceBytes + bytes > result.closure.limits.sourceBytes
        )
          throw Error("reader target source closure exceeds frozen delivery budget");
        result.closure.totals.sourceBytes += bytes;
        result.files[name] = {
          ...files[name],
          semanticScope: {
            policy: result.closure.policy,
            status: "source-only",
            ranges: [],
            reason: "reader-feature-target",
          },
        };
        sourceOnly.push(name);
      }
      result.closure.delivered = Object.keys(result.files).sort();
      readerAnswers.delivery = {
        referencedFiles: [...required].sort(),
        sourceOnly,
        boundary: "Only frozen target source added; position queries and compiled-file coverage unchanged",
      };
      result.readerFeatures = readerAnswers;
    }
    return result;
  } finally {
    await session.dispose();
  }
}
