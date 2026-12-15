/** Offline LSP facts, scheduled by document scope rather than whole-repository token scans. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { startLanguageServer } from "./symbols-lsp.mjs";
import { goPositionPlan } from "../go/gopls-file-batch.mjs";
import { digest, keyOf } from "../../storage/content-identity.mjs";
import { SemanticScope, mergeRanges, isTestSource } from "../symbols-scope.mjs";
import { createCandidateParser, candidateToolDigest } from "../providers/symbols-language-candidates.mjs";
import { PositionQueryCache, PositionCheckpointBatch } from "../providers/symbols-query-cache.mjs";
import { LspQueryJournal } from "./symbols-lsp-query-journal.mjs";
import {
  normalizeLspPositionResponse,
  classifyLspPositionResponse,
} from "./symbols-lsp-position-response.mjs";
import {
  createLspSemanticIdentity,
  createLspCaptureRebaser,
  lspClientCapabilities,
} from "../symbols-semantic-identity.mjs";
import {
  putRawQueryObject,
  readRawQueryObject,
  rawQueryReferenceKey,
} from "../../storage/query/raw-query-codec.mjs";
import {
  unsupportedGoBuiltinImport,
  UNSAFE_IMPORT_DEFINITION_ERROR,
} from "../go/symbols-go-builtin-position.mjs";
import { assertLspHealth, healthyLspSeal } from "./symbols-lsp-health.mjs";
import { lspHoverMarkdown } from "./symbols-lsp-hover.mjs";
import { collectLspReaderFeatures, LSP_READER_ABI } from "./reader/symbols-lsp-reader.mjs";
import { lspReaderSource } from "./symbols-lsp-source-coordinates.mjs";
import {
  prepareLspReaderInputs,
  attachLspReaderDelivery,
  supportsLspSource,
  selectLspReaderFiles,
} from "./reader/symbols-lsp-reader-native.mjs";
import { LspReaderQueryCache } from "./reader/symbols-lsp-reader-cache.mjs";
import { requestLspReaderRecord, preserveReaderCapture } from "./reader/symbols-lsp-reader-response.mjs";
import { checkpointInputSeal } from "../providers/symbols-input-seal.mjs";
import { withSemanticCheckpointTransaction } from "../../semantic/article/semantic-checkpoint-transaction.mjs";
import { jdtReaderSources } from "../java/symbols-jdt-reader-sources.mjs";
import { jdtSourcePreflight } from "../java/symbols-jdt-source-preflight.mjs";
import { cachedCompleteReader } from "../reader/symbols-reader-complete-cache.mjs";
import { cachedRawLspReader } from "./reader/symbols-lsp-reader-replay.mjs";
import { offlineReaderRecipe } from "../providers/symbols-provider-reader-normalize.mjs";
import {
  offlineReaderAdapter,
  lspPositionCacheIdentity,
  lspReaderRawCacheIdentity,
} from "./symbols-lsp-cache-identity.mjs";
import { validateGoProjectBuildFiles, goProjectSourceAdmitted } from "../go/go-project-build-files.mjs";
import { preflightGoDiagnostics } from "../go/symbols-go-diagnostic-preflight.mjs";
import { supportsGoAuthoredDiagnosticBarrier } from "../go/go-syntax-document-barrier.mjs";
import { goWorkspaceRoot, goServerEnvironment, leaseImportedGoSyntax } from "../go/gopls-workspace.mjs";
import { createPositionReader } from "./symbols-lsp-position-reader.mjs";
import {
  leaseFrozenGoBuildDocuments,
  leaseAuthoredGoDocuments,
  GO_AUTHORED_SYNTAX_BATCH_LIMIT,
} from "../go/go-authored-syntax-batch.mjs";
import {
  validatePythonDiagnosticPolicy,
  nativeCompilationDiagnostics,
} from "../python/python-source-diagnostic-policy.mjs";
import { nativeWorkspaceSymbolPlanFor } from "../workspace/native-workspace-symbol-plan.mjs";
import {
  leaseFrozenPythonImportedSyntax,
  pythonImportedSyntaxPolicyFor,
  frozenPythonAuthoredSyntaxNames,
} from "../python/python-imported-syntax-lease.mjs";

const languageIds = { rust: "rust", java: "java", python: "python", go: "go", vue: "vue" };
const methods = {
  definitions: "definition",
  declarations: "declaration",
  typeDefinitions: "typeDefinition",
  implementations: "implementation",
  references: "references",
};

export const INDIRECT_SIGNATURE_BOUNDARY = "indirect-dependency-signature-implementation";
export const REFERENCE_DELIVERY_BOUNDARY = "reference-does-not-admit-new-dependency-source";
export const EXTERNAL_REFERENCE_QUERY_BOUNDARY = "external-symbol-global-references";
const EXTERNAL_IMPLEMENTATION_BOUNDARY = "external-implementation-outside-project";
/** Definition identity alone is insufficient when an SDK AST is open: the
 * native workspace reference set changes. Legacy contexts retain their key. */
export function lspReferenceRequestKey(definitions, syntaxContext) {
  if (syntaxContext === undefined) return keyOf(definitions);
  if (!/^[a-f0-9]{64}$/u.test(syntaxContext)) throw Error("invalid native reference syntax context");
  return keyOf("lsp-native-reference-syntax-context/1", syntaxContext, definitions);
}
export const INDIRECT_SIGNATURE_RECURSION_BOUNDARY = "indirect-dependency-signature-recursion";
export function allowReferenceDelivery({ relation, ownerDepth, delivered }) {
  return relation !== "references" || ownerDepth === 0 || delivered;
}
export function allowGlobalReferenceQuery(declarationDepths) {
  return declarationDepths.some((depth) => depth === 0);
}
/** Entry files and associated bodies retain implementation navigation. An
 * external type reached only for its class/trait signature must not enumerate
 * every implementation in that dependency project. */
export function allowImplementationEnumeration({ full, ownerDepth, contexts, offset }) {
  return (
    full ||
    ownerDepth === 0 ||
    contexts.some(
      (context) =>
        !context.signatureOnly && context.ranges.some(([start, end]) => start <= offset && offset < end),
    )
  );
}
export const allowAssociatedContextExpansion = allowImplementationEnumeration;
function markdown(value) {
  return lspHoverMarkdown(value);
}
/** A reached declaration inside a dependency body still needs its own precise
 * position. Query that compiler-returned token, never the surrounding body. */
export function lspDeclarationQueryRanges(declaration, candidates, target, signatureOnly) {
  if (!signatureOnly) return declaration.ranges;
  const token =
    candidates.find((item) => item.start <= target.start && target.start < item.end) ??
    candidates.find((item) => item.start >= target.start && item.start < target.end);
  return mergeRanges([...declaration.signatureRanges, ...(token ? [[token.start, token.end]] : [])]);
}

/** A compiler-returned package/token location can have no declaration in our
 * lexical grammar. Absence of that metadata is not permission to recursively
 * expand dependency semantics; retain the same query-plan boundary. */
export function lspTargetQueryContext(grammar, target, dependencySignature) {
  const declarations = grammar.declarations
    .filter((item) => item.start <= target.start && target.start < item.end)
    .sort((a, b) => a.end - a.start - (b.end - b.start));
  const declaration =
    declarations.find((item) => /^(?:function_|method_|constructor_)/u.test(item.kind)) ?? declarations[0];
  return declaration
    ? {
        ranges: lspDeclarationQueryRanges(declaration, grammar.candidates, target, dependencySignature),
        signatureOnly:
          dependencySignature ||
          /^(?:class_|struct_|impl_|trait_|interface_|type_declaration)/u.test(declaration.kind),
      }
    : {
        ranges: [[target.start, Math.max(target.end, target.start + 1)]],
        signatureOnly: dependencySignature,
      };
}

export async function indexLspProject(directory, names, configuration, frozenSnapshot) {
  if (!configuration.options?.readerFeatures)
    return indexLspProjectCore(directory, names, configuration, frozenSnapshot);
  return withSemanticCheckpointTransaction(
    configuration.queryCacheDirectory,
    () => indexLspProjectCore(directory, names, configuration, frozenSnapshot),
    { signal: configuration.signal },
  );
}
async function indexLspProjectCore(directory, names, configuration, frozenSnapshot) {
  const language = configuration.language;
  const positionFailurePolicy = configuration.scope?.positionFailurePolicy ?? "abort";
  if (!["abort", "retain-rpc-errors"].includes(positionFailurePolicy))
    throw Error("invalid positionFailurePolicy");
  const positionFailures = new Map();
  const positionFailuresByFile = new Map();
  validatePythonDiagnosticPolicy(configuration);
  const pythonImportedSyntaxPolicy = pythonImportedSyntaxPolicyFor(configuration);
  const dependencyPolicy = configuration.scope?.dependencyPolicy ?? "reachable-signatures";
  if (!["reachable-signatures", "full-context"].includes(dependencyPolicy))
    throw Error("invalid dependency semantic policy");
  const implementationPolicy = configuration.scope?.implementationPolicy;
  const projectImplementationsOnly = implementationPolicy === "project-only";
  if (implementationPolicy !== undefined && (!projectImplementationsOnly || language !== "java"))
    throw Error("scope.implementationPolicy supports project-only for Java");
  if (
    configuration.scope?.cacheImportedGoSyntax !== undefined &&
    typeof configuration.scope.cacheImportedGoSyntax !== "boolean"
  )
    throw Error("cacheImportedGoSyntax must be boolean");
  if (
    configuration.scope?.cacheImportedGoSyntax === true &&
    (language !== "go" ||
      typeof configuration.environment?.GOROOT !== "string" ||
      !path.isAbsolute(configuration.environment.GOROOT))
  )
    throw Error("imported Go syntax caching requires Go and an explicit frozen GOROOT");
  if (!Object.hasOwn(languageIds, language)) throw Error(`unsupported LSP language: ${language}`);
  const files = {},
    positions = new Map(),
    parsed = new Map();
  const snapshot = frozenSnapshot ?? {
    project: "local-reader",
    revision: "local",
    files: {},
    repositories: [],
  };
  const compiledGo =
    language === "go"
      ? validateGoProjectBuildFiles(configuration.projectBuildFiles, snapshot, configuration)
      : null;
  const admittedProjectSource = (name) => goProjectSourceAdmitted(name, snapshot, compiledGo);
  names = names.filter(admittedProjectSource);
  if (!names.length) throw Error("language context has no compiled frozen project source");
  const workspaceRoot =
    language === "go" ? await goWorkspaceRoot(directory, configuration, snapshot) : directory;
  const workspaceFolders = [{ uri: pathToFileURL(workspaceRoot).href, name: path.basename(workspaceRoot) }];
  const externalPaths = new Map(
    Object.entries(snapshot.externalLocations ?? {}).map(([absolute, name]) => [name, absolute]),
  );
  const sourcePath = (name) => externalPaths.get(name) ?? path.resolve(directory, name);
  async function load(name) {
    if (files[name]) return files[name];
    const absolute = sourcePath(name);
    if (!externalPaths.has(name) && !absolute.startsWith(path.resolve(directory) + path.sep))
      throw Error("LSP source escaped frozen workspace");
    const bytes = await readFile(absolute),
      hash = digest(bytes);
    if (snapshot.files[name] && snapshot.files[name].hash !== hash)
      throw Error(`LSP source changed: ${name}`);
    if (!frozenSnapshot) snapshot.files[name] = { hash, bytes: bytes.length, language, role: "project" };
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const coordinate = lspReaderSource(name, text, hash);
    positions.set(name, {
      offset: (line, character) => coordinate.offset({ line, character }),
      position: coordinate.position,
    });
    return (files[name] = { text, hash, language: snapshot.files[name]?.language ?? language });
  }
  const seeds = (configuration.scope?.seeds ?? names).filter(admittedProjectSource);
  if (!seeds.length) throw Error("language context has no compiled document seed");
  for (const name of seeds) {
    if (isTestSource(name, snapshot.files[name]))
      throw Error(`document binding points at excluded test: ${name}`);
    await load(name);
  }
  const scope = new SemanticScope(snapshot, seeds, configuration.scope);
  const pythonAuthoredNames = pythonImportedSyntaxPolicy
    ? frozenPythonAuthoredSyntaxNames(snapshot, {
        ownerOf: (name) => scope.ownership.ownerOf(name),
        admitted: admittedProjectSource,
      })
    : [];
  for (const name of pythonAuthoredNames) await load(name);
  const pythonAuthoredSources = pythonAuthoredNames.map((file) => ({ file, hash: files[file].hash }));
  // Keep association activation local to this adapter. The shared scope owns
  // budgets, delivery and deterministic file order; this small layer prevents
  // a class self-definition from opening every method body until a real call
  // reaches that member.
  const activeRanges = new Map(),
    deferredTargets = new Map();
  const expands = (name, offset) =>
    scope.seeds.has(name) ||
    (activeRanges.get(name) ?? []).some(([start, end]) => start <= offset && offset < end);
  const activate = (name, ranges) => {
    activeRanges.set(name, mergeRanges([...(activeRanges.get(name) ?? []), ...ranges]));
    const deferred = deferredTargets.get(name);
    if (!deferred) return;
    for (const [key, edge] of deferred)
      if (expands(name, edge.offset)) {
        deferred.delete(key);
        scope.target(edge.location, edge.relation, edge.from);
      }
  };
  const deferTarget = (location, relation, from, offset) => {
    if (!scope.admitTarget(location.file, relation, from)) return false;
    const deferred = deferredTargets.get(from) ?? new Map();
    deferred.set(`${offset}:${relation}:${location.file}:${location.start}:${location.end}`, {
      location,
      relation,
      from,
      offset,
    });
    deferredTargets.set(from, deferred);
    return true;
  };
  const implementationTargetAdmitted = (name, relation, from) => {
    if (
      !projectImplementationsOnly ||
      relation !== "implementations" ||
      (snapshot.files[name] && scope.ownership.ownerOf(name).depth === 0)
    )
      return true;
    scope.boundaries.set(`${from}\0${relation}\0${EXTERNAL_IMPLEMENTATION_BOUNDARY}`, {
      from,
      relation,
      file: from,
      reason: EXTERNAL_IMPLEMENTATION_BOUNDARY,
    });
    return false;
  };
  const referenceAdmitted = (name, relation, from) => {
    if (!implementationTargetAdmitted(name, relation, from)) return false;
    if (!admittedProjectSource(name)) {
      scope.boundaries.set(`${from}\0${relation}\0${name}`, {
        from,
        relation,
        file: name,
        reason: "project-file-outside-native-build-context",
      });
      return false;
    }
    if (
      scope.deliveryPolicy === "frozen-targets" ||
      !snapshot.files[name] ||
      allowReferenceDelivery({
        relation,
        ownerDepth: scope.ownership.ownerOf(name).depth,
        delivered: scope.delivered.has(name),
      })
    )
      return true;
    scope.boundaries.set(`${from}\0${relation}\0${name}`, {
      from,
      relation,
      file: name,
      reason: REFERENCE_DELIVERY_BOUNDARY,
    });
    return false;
  };
  const sourceUris = new Map(),
    uriNames = new Map();
  const uriFor = (name) => sourceUris.get(name) ?? pathToFileURL(sourcePath(name)).href;
  const virtualCodes = new Map();
  const attachedSources = new Map();
  const attachedSourceBoundaries = new Map();
  const attachedSourceNames = new Map();
  let preflightJavaSource = async () => null;
  if (language === "java" && configuration.server.sourceAsset) {
    const asset = configuration.server.sourceAsset;
    const bytes = await readFile(new URL("../../../../" + asset.path, import.meta.url));
    if (digest(bytes) !== asset.sha256) throw Error("Java source attachment inventory changed");
    preflightJavaSource = jdtSourcePreflight({
      artifacts: JSON.parse(bytes).mavenSourcePreparation?.artifacts,
    });
  }
  if (language === "java")
    for (const [name, file] of Object.entries(snapshot.files))
      if (file.language === "java") {
        const names = attachedSourceNames.get(file.hash) ?? [];
        names.push(name);
        attachedSourceNames.set(file.hash, names);
      }
  async function location(value, relation, from) {
    const uri = value?.targetUri ?? value?.uri,
      range = value?.targetSelectionRange ?? value?.range;
    // JDT supplies real attached source using a virtual URI. Accept it only
    // when the bytes match exactly one frozen source, never a decompiled guess.
    if (language === "java" && uri?.startsWith("jdt:") && range) {
      // Class-file URIs are external unless already mapped to an authored file.
      // Filter before resolving or loading an attachment.
      if (!implementationTargetAdmitted(uriNames.get(uri), relation, from)) return [];
      if (relation === "references" && !uriNames.has(uri) && scope.deliveryPolicy !== "frozen-targets") {
        scope.boundaries.set(`${from}\0${relation}\0${uri}`, {
          from,
          relation,
          file: uri,
          reason: REFERENCE_DELIVERY_BOUNDARY,
        });
        return [];
      }
      if (!attachedSources.has(uri))
        attachedSources.set(
          uri,
          (async () => {
            const boundary = await preflightJavaSource(uri, (method, params) => query(method, params, from));
            if (boundary) {
              attachedSourceBoundaries.set(uri, boundary);
              return null;
            }
            return query("java/classFileContents", { uri }, from);
          })().then((text) => {
            if (typeof text !== "string") return null;
            const hash = digest(Buffer.from(text));
            const matches = attachedSourceNames.get(hash) ?? [];
            return matches.length === 1 ? matches[0] : null;
          }),
        );
      const name = await attachedSources.get(uri);
      if (!name) {
        scope.boundaries.set(`${from}:${relation}:${uri}`, {
          from,
          relation,
          file: uri,
          reason: "unfrozen-attached-source",
          ...attachedSourceBoundaries.get(uri),
        });
        return [];
      }
      if (!referenceAdmitted(name, relation, from)) return [];
      if (!scope.admitTarget(name, relation, from)) return [];
      sourceUris.set(name, uri);
      uriNames.set(uri, name);
      await load(name);
      const item = {
        file: name,
        start: positions.get(name).offset(range.start.line, range.start.character),
        end: positions.get(name).offset(range.end.line, range.end.character),
      };
      return [item];
    }
    if (language === "vue" && uri?.startsWith("volar-embedded-content:") && range) {
      const require = createRequire(configuration.server.command);
      const { URI } = require("vscode-uri"),
        { SourceMap } = require("@volar/source-map");
      const { TextDocument } = require("vscode-languageserver-textdocument");
      const embedded = URI.parse(uri),
        fileUri = decodeURIComponent(embedded.path.substring(1));
      const virtualCodeId = decodeURIComponent(embedded.authority);
      if (!virtualCodes.has(uri))
        virtualCodes.set(uri, query("volar/client/virtualFile", { fileUri, virtualCodeId }, from));
      const virtual = await virtualCodes.get(uri);
      if (!virtual?.content || !virtual.mappings)
        throw Error("Vue server omitted requested virtual source map");
      const document = TextDocument.create(uri, "typescript", 1, virtual.content),
        result = [];
      for (const [sourceUri, mappings] of Object.entries(virtual.mappings)) {
        if (!sourceUri.startsWith("file:")) continue;
        const name = path.relative(directory, fileURLToPath(sourceUri)).split(path.sep).join("/");
        if (!referenceAdmitted(name, relation, from)) continue;
        if (!scope.admitTarget(name, relation, from)) continue;
        await load(name);
        const source = TextDocument.create(sourceUri, files[name].language, 1, files[name].text);
        for (const [start, end] of new SourceMap(mappings).toSourceRange(
          document.offsetAt(range.start),
          document.offsetAt(range.end),
          true,
        ))
          result.push(
            ...(await location(
              { uri: sourceUri, range: { start: source.positionAt(start), end: source.positionAt(end) } },
              relation,
              from,
            )),
          );
      }
      if (!result.length)
        scope.boundaries.set(`${from}:${relation}:${uri}`, {
          from,
          relation,
          file: uri,
          reason: "generated-only-location",
        });
      return result;
    }
    if (!uri?.startsWith("file:") || !range) {
      if (uri)
        scope.boundaries.set(`${from}:${relation}:${uri}`, {
          from,
          relation,
          file: uri,
          reason: "unsupported-source-location",
        });
      return [];
    }
    const absolute = fileURLToPath(uri);
    const name =
      snapshot.externalLocations?.[absolute] ?? path.relative(directory, absolute).split(path.sep).join("/");
    if (!referenceAdmitted(name, relation, from)) return [];
    if (!scope.admitTarget(name, relation, from)) return [];
    await load(name);
    const item = {
      file: name,
      start: positions.get(name).offset(range.start.line, range.start.character),
      end: positions.get(name).offset(range.end.line, range.end.character),
    };
    return [item];
  }
  const server = configuration.server;
  if (
    !server ||
    typeof server.command !== "string" ||
    !Array.isArray(server.args ?? []) ||
    !/^[a-f0-9]{64}$/u.test(server.sha256 ?? "") ||
    digest(await readFile(server.command)) !== server.sha256
  )
    throw Error(`${language}: LSP server executable is not frozen by an exact digest`);
  const candidateDigest = await candidateToolDigest();
  if (configuration.candidateToolSha256 && configuration.candidateToolSha256 !== candidateDigest)
    throw Error("candidate tooling changed since lock");
  // The generated module files are semantic inputs, but their cache-directory
  // names are not. Hash them before preparing seals or portable identities.
  const modfile = /(?:^|\s)-modfile=([^\s]+)/u.exec(configuration.environment?.GOFLAGS ?? "")?.[1];
  if (modfile) {
    const derived = await Promise.all(
      [modfile, modfile.replace(/\.mod$/u, ".sum")].map(async (filename) => [
        filename,
        digest(await readFile(filename)),
      ]),
    );
    configuration = {
      ...configuration,
      derivedCriticalInputs: [...(configuration.derivedCriticalInputs ?? []), ...derived],
    };
  }
  const readerInputs = await prepareLspReaderInputs({ configuration, snapshot, sourcePath, language });
  const clientCapabilities = lspClientCapabilities(Boolean(readerInputs));
  const semanticIdentity =
    configuration.rawToolchain && ["go", "python"].includes(language)
      ? createLspSemanticIdentity({
          snapshot,
          configuration,
          directory,
          language,
          toolchain: configuration.rawToolchain,
          capabilities: clientCapabilities,
          openedSources: pythonImportedSyntaxPolicy ? pythonAuthoredNames : seeds,
        })
      : null;
  const queryImplementation = keyOf(
    "lsp-position-request/8",
    await Promise.all(
      ["symbols-lsp.mjs", "symbols-lsp-errors.mjs", "symbols-lsp-health.mjs"].map(async (name) => [
        name,
        await readFile(new URL(name, import.meta.url), "utf8"),
      ]),
    ),
  );
  const rawCache = configuration.queryCacheDirectory
    ? new PositionQueryCache(
        configuration.queryCacheDirectory,
        semanticIdentity
          ? keyOf("lsp-position-capture/2", semanticIdentity.compilation.identity, "lsp-response/1")
          : lspPositionCacheIdentity({
              queryImplementation,
              directory,
              snapshot,
              language,
              configuration,
              seeds,
              captureFormat: "lsp-response/1",
              ...(pythonImportedSyntaxPolicy ? { pythonAuthoredSources } : {}),
            }),
        { onInvalid: (event) => configuration.onProgress?.({ type: 2, ...event }) },
      )
    : null;
  const rawBinding =
    semanticIdentity && rawCache ? await putRawQueryObject(rawCache.store, semanticIdentity.bindings) : null;
  const rawContext =
    semanticIdentity && rawCache
      ? await putRawQueryObject(rawCache.store, semanticIdentity.compilation)
      : null;
  const rawSource =
    semanticIdentity && rawCache ? await putRawQueryObject(rawCache.store, semanticIdentity.source) : null;
  const rawPlan =
    semanticIdentity && rawCache ? await putRawQueryObject(rawCache.store, semanticIdentity.queryPlan) : null;
  const rebasers = new Map();
  const serverErrors = [];
  const configuredSettings = configuration.settings ?? configuration.initializationOptions?.settings ?? {};
  const goplsSettings = configuredSettings.gopls;
  // This pinned adapter collects frozen documents, not keystrokes. Keep both diagnostic phases and shorten only the debounce.
  const settings =
    language === "go" &&
    supportsGoAuthoredDiagnosticBarrier(server) &&
    !Object.keys(goplsSettings ?? {}).some((key) => key.split(".").at(-1) === "diagnosticsDelay")
      ? { ...configuredSettings, gopls: { ...goplsSettings, diagnosticsDelay: "1ms" } }
      : configuredSettings;
  let workspaceReady = language !== "java";
  const serverMessage = (message) => {
    configuration.onProgress?.(message);
    if (message.type === 1) serverErrors.push(message.message);
  };
  const lsp = startLanguageServer(server.command, server.args ?? [], {
    cwd: workspaceRoot,
    env:
      language === "go"
        ? goServerEnvironment(server, configuration.environment)
        : (configuration.environment ?? {}),
    trace: configuration.onProgress,
    notificationHandlers: {
      "window/logMessage": serverMessage,
      "window/showMessage": serverMessage,
      "language/status": (status) => {
        if (status.type === "Started") workspaceReady = true;
        if (status.type === "Error") serverErrors.push(status.message);
      },
      "experimental/serverStatus": (status) => {
        if (status.health === "error") serverErrors.push(status.message ?? "language server unhealthy");
      },
      "$/progress": (event) => {
        if (language === "rust" && /cargo metadata: failed exit status/u.test(event.value?.message ?? ""))
          serverErrors.push(event.value.message);
      },
    },
    requestHandlers: {
      "workspace/configuration": (params) =>
        (params?.items ?? []).map(
          (item) =>
            settings[item.section] ??
            item.section?.split(".").reduce((value, key) => value?.[key], settings) ??
            {},
        ),
      "workspace/workspaceFolders": () => workspaceFolders,
    },
  });
  const checkHealth = () => assertLspHealth(language, serverErrors);
  const basicInputSeal = readerInputs
    ? healthyLspSeal(checkpointInputSeal(readerInputs.beforeSave), checkHealth)
    : null;
  const basicCheckpoints = rawCache
    ? new PositionCheckpointBatch(rawCache, {
        verify: basicInputSeal,
        checkHealth,
      })
    : null;
  const queryJournal =
    language === "java" && rawCache && basicInputSeal
      ? new LspQueryJournal(configuration.queryCacheDirectory, rawCache.identity, {
          verify: basicInputSeal,
          checkHealth,
        })
      : null;
  const saveBasicCheckpoint = (checkpoint) => basicCheckpoints.stage(checkpoint);
  const parser = createCandidateParser();
  const positionLimitContext = (name) => ({
    builtinDocumentation:
      Boolean(configuration.environment?.GOROOT) &&
      externalPaths.has(name) &&
      sourcePath(name) === path.join(configuration.environment.GOROOT, "src/builtin/builtin.go"),
  });
  const builtinImportUnsupported = (method, params, name, message) =>
    message === UNSAFE_IMPORT_DEFINITION_ERROR &&
    method === "textDocument/definition" &&
    unsupportedGoBuiltinImport({
      language,
      version: server.version,
      method,
      message,
      frozenGoRuntime:
        configuration.requireRuntimeInventory === true &&
        Boolean(server.sourceAsset) &&
        configuration.server.sourceInputs?.some(
          (input) =>
            input.language === "go" &&
            input.root === path.join(configuration.environment?.GOROOT ?? "", "src") &&
            input.extensions?.includes(".go"),
        ),
      grammar: parsed.get(name),
      bytes: Buffer.from(files[name].text),
      offset: positions.get(name).offset(params.position.line, params.position.character),
    });
  const actualCapturedQuery = async (
    method,
    params,
    name,
    timeout = configuration.requestTimeoutMs ?? 60000,
  ) => {
    configuration.onProgress?.({ method, params });
    scope.charge("requests", 1, name);
    if (scope.totals.requests % 500 === 0)
      console.error(`[${language}:scope] ${scope.totals.requests} requests · ${method} · ${name}`);
    let response,
      phase = "request";
    try {
      response = await lsp.requestCaptured(method, params, timeout);
      phase = "input-health-seal";
      // Journal pages are provisional until flush verifies the full inventory.
      // Rewalking the SDK every N fast RPCs inside this transaction duplicates
      // that work. Health is still checked on every response; position and
      // journal manifests plus final capture always retain their full seals.
      if (queryJournal) checkHealth();
      else await basicInputSeal?.();
      return rawBinding ? { ...response, origin: rawBinding } : response;
    } catch (error) {
      const failure = new Error(
        `${language}:${name}:${method}:${JSON.stringify(params.position ?? params.uri)}: ${error.message}`,
        {
          cause: error,
        },
      );
      // A response received before a health/seal failure is still evidence,
      // not a reusable answer. Preserve it and the exact request for diagnosis.
      failure.lspFailure = error.lspFailure ?? {
        method,
        params,
        file: name,
        phase,
        capture: response ?? null,
        validForReuse: false,
        message: error.message,
      };
      throw failure;
    }
  };
  const capturedQuery = (method, params, name, timeout) =>
    queryJournal
      ? queryJournal.query({
          method,
          params,
          file: name,
          sourceHash: files[name].hash,
          collect: () => actualCapturedQuery(method, params, name, timeout),
        })
      : actualCapturedQuery(method, params, name, timeout);
  const rebaserFor = async (capture) => {
    if (!capture.origin) throw Error("raw response has no authenticated source bindings");
    const key = rawQueryReferenceKey(capture.origin);
    if (!rebasers.has(key))
      rebasers.set(
        key,
        readRawQueryObject(rawCache.store, capture.origin)
          .then((previous) => createLspCaptureRebaser(previous, semanticIdentity.bindings))
          .catch((error) => {
            rebasers.delete(key);
            throw error;
          }),
      );
    return rebasers.get(key);
  };
  const validateRawBindings = rawBinding
    ? async (record) => {
        for (const capture of [record.hover, ...Object.values(record.relations ?? {})])
          if (capture?.kind !== "lsp-not-requested/1") await rebaserFor(capture ?? {});
      }
    : undefined;
  const classify = async (capture, method, params, name, retainFailure = false) => {
    const normalizer = retainFailure ? classifyLspPositionResponse : normalizeLspPositionResponse;
    const answer = normalizer(capture, {
      language,
      version: server.version,
      method,
      positionContext: positionLimitContext(name),
      unsupportedPosition: (message) => builtinImportUnsupported(method, params, name, message),
    });
    if (!rawBinding || capture.kind === "lsp-not-requested/1") return answer;
    const rebase = await rebaserFor(capture);
    return { ...answer, value: rebase(answer.value) };
  };
  const query = async (method, params, name, timeout) => {
    const answer = await classify(await capturedQuery(method, params, name, timeout), method, params, name);
    return answer.status === "unsupported" ? { docsUnsupportedPosition: answer.reason } : answer.value;
  };
  const symbols = [],
    occurrences = [],
    hovers = [],
    compilation = {},
    contextualQueries = {},
    opened = new Set(),
    references = new Map();
  const referenceGroups = new Map(),
    referenceAnswers = new Map(),
    referenceIdentities = new WeakMap();
  let importedGoLease = null;
  let importedGoLeaseFile = null;
  let importedPythonLease = null;
  let importedPythonLeaseFile = null;
  const releaseImportedPython = () => {
    importedPythonLease?.release();
    importedPythonLease = null;
    importedPythonLeaseFile = null;
  };
  const pythonImportContext =
    pythonImportedSyntaxPolicy &&
    keyOf(
      pythonImportedSyntaxPolicy,
      snapshot.digest,
      server.sha256,
      server.sourceAsset?.sha256,
      configuration.settings,
      configuration.initializationOptions,
      configuration.environment,
      configuration.module,
      pythonAuthoredSources,
    );
  let goBuildViews = null;
  let goAuthoredAckUsed = false;
  let readerCaptureActive = false;
  let readerCache = null;
  let readerCacheCompleted = false;
  async function open(name) {
    await load(name);
    // The SDK AST is never allowed to leak into an authored query or a
    // different SDK file. Versioned leases keep only one native SDK open.
    if (importedPythonLeaseFile !== name) releaseImportedPython();
    // A dependency is queried in the importing workspace's real build context.
    // didOpen would promote compiler-owned stubs (e.g. typeshed builtins) into
    // standalone authored files and apply a different diagnostic contract.
    if (!seeds.includes(name) && scope.ownership.ownerOf(name).depth > 0) {
      if (pythonImportedSyntaxPolicy && /\.pyi?$/u.test(name)) {
        if (importedPythonLeaseFile === name) return;
        importedPythonLease = await leaseFrozenPythonImportedSyntax(
          lsp,
          { file: name, uri: uriFor(name), text: files[name].text, hash: files[name].hash },
          {
            configuration,
            projectContext: pythonImportContext,
            authoredSources: pythonAuthoredSources,
            beforeSave: basicInputSeal,
            checkHealth,
            timeoutMs: configuration.diagnosticTimeoutMs ?? 60000,
            signal: configuration.signal,
          },
        );
        importedPythonLeaseFile = name;
        return;
      }
      // Go packages differ from compiler-owned stubs: an editor may open an
      // imported Go file in the SAME module/build view to retain syntax. Opt in
      // explicitly; never promote builtin/unsafe documentation or other
      // languages' dependency stubs into authored compilation evidence.
      const pseudoSource = ["builtin/builtin.go", "unsafe/unsafe.go"].some(
        (relative) =>
          configuration.environment?.GOROOT &&
          sourcePath(name) === path.join(configuration.environment.GOROOT, "src", relative),
      );
      if (
        language === "go" &&
        (configuration.scope?.cacheImportedGoSyntax === true || readerCaptureActive) &&
        !pseudoSource
      ) {
        if (importedGoLease && importedGoLeaseFile === name) return;
        importedGoLease?.release();
        importedGoLease = null;
        importedGoLease = await leaseImportedGoSyntax(
          lsp,
          { uri: uriFor(name), text: files[name].text },
          (method, params) => query(method, params, name),
          goBuildViews,
          { server, timeoutMs: configuration.diagnosticTimeoutMs ?? 60000 },
        );
        importedGoLeaseFile = name;
      }
      return;
    }
    if (opened.has(name)) return;
    if (language === "go") {
      // Authored entry files are not exempt: gopls auto-creates platform or
      // module views on didOpen. Reject that change before any position query,
      // rather than silently blending answers from a different build.
      const lease = await leaseImportedGoSyntax(
        lsp,
        { uri: uriFor(name), text: files[name].text },
        (method, params) => query(method, params, name),
        goBuildViews,
        { authored: true, server, timeoutMs: configuration.diagnosticTimeoutMs ?? 60000 },
      );
      goAuthoredAckUsed ||= supportsGoAuthoredDiagnosticBarrier(server);
      goBuildViews ??= lease.views;
      // This is an authored document, retained until server shutdown. Only
      // imported temporary leases are closed by the dependency scheduler.
      opened.add(name);
      return;
    }
    lsp.notify("textDocument/didOpen", {
      textDocument: {
        uri: uriFor(name),
        languageId: files[name].language,
        version: 1,
        text: files[name].text,
      },
    });
    opened.add(name);
  }
  try {
    const initialized = await lsp.initialize(
      {
        processId: process.pid,
        rootUri: pathToFileURL(workspaceRoot).href,
        workspaceFolders,
        capabilities: clientCapabilities,
        initializationOptions: configuration.initializationOptions ?? {},
      },
      configuration.initializeTimeoutMs ?? 60000,
    );
    const positionPlan = language === "go" ? goPositionPlan(lsp) : null;
    // Servers with workspace-folder support (including basedpyright) defer
    // workspace settings until this lifecycle notification. Replying to later
    // workspace/configuration requests alone does not initialize analysis.
    lsp.notify("workspace/didChangeConfiguration", { settings });
    if (language === "go" && configuration.projectBuildFiles) {
      // Native compilation already proves these exact immutable authored
      // bytes belong to this module/platform. Batch only that bounded set;
      // compare the actual server views before and after every batch. The
      // batch uses the existing global idle barrier, not the custom imported
      // syntax diagnostic barrier; it does not require a patched gopls.
      for (let at = 0; at < seeds.length; at += GO_AUTHORED_SYNTAX_BATCH_LIMIT) {
        const batch = seeds.slice(at, at + GO_AUTHORED_SYNTAX_BATCH_LIMIT);
        const lease = await leaseFrozenGoBuildDocuments(
          lsp,
          {
            directory,
            snapshot,
            configuration,
            proof: configuration.projectBuildFiles,
            documents: batch.map((name) => ({ file: name, uri: uriFor(name), text: files[name].text })),
          },
          (method, params) => query(method, params, batch[0]),
          goBuildViews,
        );
        goBuildViews ??= lease.views;
        // Authored documents remain open until process shutdown; their
        // individual version-1 diagnostic preflight still runs below.
        for (const name of lease.files) opened.add(name);
      }
    } else if (language === "go") {
      // No compiler file proof: the same before/after view comparison guards
      // each bounded batch, so one quiet window replaces one per authored file.
      const authored = seeds.filter((name) => !opened.has(name));
      for (let at = 0; at < authored.length; at += GO_AUTHORED_SYNTAX_BATCH_LIMIT) {
        const batch = authored.slice(at, at + GO_AUTHORED_SYNTAX_BATCH_LIMIT);
        const lease = await leaseAuthoredGoDocuments(
          lsp,
          batch.map((name) => ({ file: name, uri: uriFor(name), text: files[name].text })),
          (method, params) => query(method, params, batch[0]),
          goBuildViews,
        );
        goBuildViews ??= lease.views;
        for (const name of lease.files) opened.add(name);
      }
    }
    for (const name of pythonImportedSyntaxPolicy ? pythonAuthoredNames : seeds) await open(name);
    await lsp.waitReady(() => workspaceReady || serverErrors.length, configuration.indexTimeoutMs ?? 600000);
    if (serverErrors.length)
      throw Error(`${language}: workspace did not reach ready state: ${serverErrors.join("; ")}`);
    await lsp.waitIdle(configuration.indexTimeoutMs ?? 600000);
    if (serverErrors.length)
      throw Error(`${language}: workspace analysis failed: ${serverErrors.join("; ")}`);
    if (language === "go") {
      const preflight = await preflightGoDiagnostics({
        files: seeds.map((name) => ({ file: name, uri: uriFor(name), sourceHash: files[name].hash })),
        checkHealth,
        timeoutMs: Math.min(configuration.diagnosticTimeoutMs ?? 60000, scope.runtimeTimeoutMs ?? Infinity),
        waitDiagnostics: (uri, version, timeout) => lsp.waitDiagnostics(uri, version, timeout),
      });
      console.error(
        `[go:preflight] ${JSON.stringify({
          files: preflight.files.length,
          passed: preflight.passed,
          failed: preflight.files.filter((item) => item.status === "failed").map((item) => item.file),
          elapsedMs: preflight.elapsedMs,
          positionQueriesIssued: 0,
        })}`,
      );
      if (!preflight.passed) {
        await basicInputSeal?.({ full: true });
        checkHealth();
        const error = Error(
          "go: authored compilation preflight failed before position queries: " +
            preflight.files
              .filter((item) => item.status === "failed")
              .map((item) => item.file)
              .join(", "),
        );
        error.compilationFailure = {
          ...preflight,
          project: snapshot.project,
          snapshot: snapshot.digest,
          phase: "before-position-collection",
          platform: configuration.environment?.GOOS,
          sourceInputsVerified: Boolean(basicInputSeal),
        };
        throw error;
      }
    }
    let task;
    while ((task = scope.next())) {
      const { name, full, targets } = task;
      console.error(
        `[${language}:scope] ${name} · ${full ? "full" : `${targets.length} targets`} · ${hovers.length} positions`,
      );
      await load(name);
      if (!supportsLspSource(language, files[name].language)) {
        // A native definition may target a different language (e.g. Go's
        // compiler-selected assembly TEXT entry). Deliver its exact frozen
        // bytes/coordinates, but never parse/query it as fictitious Go syntax.
        if (seeds.includes(name))
          throw Error(`${language}: document seed uses unsupported service language ${files[name].language}`);
        contextualQueries[name] = {
          context: "source-only-language-target",
          language: files[name].language,
          sourceHash: files[name].hash,
          owner: scope.ownership.ownerOf(name).id,
        };
        scope.boundaries.set(`${name}\0language-service\0${files[name].language}`, {
          from: name,
          relation: "language-service",
          file: name,
          reason: "unsupported-target-language",
        });
        continue;
      }
      await open(name);
      if (!parsed.has(name))
        parsed.set(name, await parser.analyze(sourcePath(name), files[name].language, files[name].hash));
      const grammar = parsed.get(name);
      const checkpoint =
        rawCache &&
        (await basicCheckpoints.file(
          name,
          files[name].hash,
          importedPythonLease?.context ?? (opened.has(name) ? "workspace-document" : "imported-library"),
        ));
      let queried = 0;
      const dependencySignature =
        !full && scope.ownership.ownerOf(name).depth > 0 && dependencyPolicy === "reachable-signatures";
      const contexts = full
        ? [{ ranges: [[0, Buffer.byteLength(files[name].text)]], signatureOnly: false }]
        : targets.map((target) => lspTargetQueryContext(grammar, target, dependencySignature));
      const ranges = mergeRanges(contexts.flatMap((context) => context.ranges));
      scope.cover(name, ranges);
      activate(
        name,
        contexts.filter((context) => !context.signatureOnly).flatMap((context) => context.ranges),
      );
      const candidates = grammar.candidates.filter(
        (candidate) =>
          ranges.some(([a, b]) => a <= candidate.start && candidate.start < b) &&
          !scope.positions.has(`${name}\0${candidate.start}`),
      );
      const fileBytes = candidates.length ? Buffer.from(files[name].text) : null;
      const coordinate = positions.get(name);
      const uri = uriFor(name);
      const ownerDepth = scope.ownership.ownerOf(name).depth;
      const timeout = configuration.requestTimeoutMs ?? 60000;
      const readPosition = createPositionReader({
        count: candidates.length,
        plan: positionPlan,
        describe: (at) => {
          const { start } = candidates[at];
          return {
            start,
            params: { textDocument: { uri }, position: coordinate.position(start) },
            allowImplementations: allowAssociatedContextExpansion({
              full,
              ownerDepth,
              contexts,
              offset: start,
            }),
          };
        },
        read: (start) =>
          checkpoint &&
          rawCache.get(checkpoint, start, {
            validate: validateRawBindings,
            onInvalid: (event) => configuration.onProgress?.({ type: 2, ...event }),
          }),
        request: ({ method, params }) =>
          capturedQuery(method, params, name, method === "textDocument/hover" ? 30000 : timeout),
        collect: async (capture, queries) => {
          for (const query of queries) {
            configuration.onProgress?.({ method: query.method, params: query.params });
            scope.charge("requests", 1, name);
          }
          const captures = await capture(
            lsp,
            queries.map((query) => ({
              ...query,
              timeout: query.method === "textDocument/hover" ? 30000 : timeout,
            })),
            {
              retain: rawCache ? (response) => putRawQueryObject(rawCache.store, response) : undefined,
              timeout,
            },
          );
          await basicInputSeal?.();
          checkHealth();
          return captures.map((response) => (rawBinding ? { ...response, origin: rawBinding } : response));
        },
      });
      for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex++) {
        const candidate = candidates[candidateIndex];
        if (!scope.candidate(name, candidate.start)) continue;
        const token = { file: name, start: candidate.start, end: candidate.end };
        const { cached, parallel, params, allowImplementations } = await readPosition(candidateIndex);
        const response = cached
          ? cached.hover
          : parallel && Object.hasOwn(parallel, "hover")
            ? parallel.hover
            : initialized.capabilities.hoverProvider
              ? await capturedQuery("textDocument/hover", params, name, 30000)
              : {
                  kind: "lsp-not-requested/1",
                  method: "textDocument/hover",
                  reason: "unsupported-capability",
                };
        const rawRecord = cached ?? {
          query: token,
          hover: response,
          // All requests have already settled. Retain every actual response
          // even if hover classification fails before the relations loop.
          relations: Object.fromEntries(
            Object.entries(parallel ?? {}).filter(([action]) => action !== "hover"),
          ),
        };
        let rawChanged = !cached;
        const normalizePosition = async (capture, method) => {
          try {
            const answer = await classify(
              capture,
              method,
              params,
              name,
              positionFailurePolicy === "retain-rpc-errors",
            );
            if (answer.status === "failed") {
              const failure = {
                ...token,
                context: scope.identity,
                status: "failed",
                method,
                reason: answer.reason,
                code: answer.failure.response.error.code,
                captureDigest: keyOf(capture),
              };
              const failureKey = `${name}\0${token.start}\0${method}`;
              if (!positionFailures.has(failureKey)) {
                scope.charge("semanticBytes", Buffer.byteLength(JSON.stringify(capture)), name);
                const failures = positionFailuresByFile.get(name) ?? [];
                failures.push(failure);
                positionFailuresByFile.set(name, failures);
              }
              positionFailures.set(failureKey, { ...failure, capture });
              return { ...answer, failure };
            }
            return answer;
          } catch (error) {
            // Retain the actual failed envelope for diagnosis, but never use a
            // failed position as a completed cache hit on the next attempt.
            if (checkpoint) {
              await rawCache.set(checkpoint, token.start, {
                ...rawRecord,
                queryFailure: { method, message: error.message },
              });
              await saveBasicCheckpoint(checkpoint);
              await basicCheckpoints.flush();
            }
            throw error;
          }
        };
        const hoverAnswer = await normalizePosition(response, "textDocument/hover");
        const hoverValue = hoverAnswer.value;
        const text = markdown(hoverValue);
        const hoverRange = hoverValue?.range
          ? {
              start: positions
                .get(name)
                .offset(hoverValue.range.start.line, hoverValue.range.start.character),
              end: positions.get(name).offset(hoverValue.range.end.line, hoverValue.range.end.character),
            }
          : token;
        const hover = {
          ...token,
          ...hoverRange,
          queryOffset: token.start,
          context: scope.identity,
          status: hoverAnswer.status === "failed" ? "failed" : text.trim() ? "result" : "empty",
          ...(hoverAnswer.status === "failed"
            ? { reason: hoverAnswer.reason, failure: hoverAnswer.failure }
            : {}),
          ...(text.trim() ? { markdown: text } : {}),
        };
        if (hoverAnswer.status !== "unsupported") hovers.push(hover);
        const symbol = {
          id: keyOf("scoped-lsp-position/1", scope.identity, name, token.start, token.end),
          name: fileBytes.toString("utf8", token.start, token.end),
          kind: "symbol",
          language,
          status: "partial",
          query: token,
          capabilities: {},
          relationStatus: {},
        };
        let definitions;
        for (const [action, method] of Object.entries(methods)) {
          symbol[action] = [];
          if (!initialized.capabilities[`${method}Provider`]) {
            symbol.capabilities[action] = "unsupported";
            symbol.relationStatus[action] = "unsupported";
            continue;
          }
          if (action === "implementations" && !allowImplementations) {
            symbol.capabilities[action] = "available";
            symbol.relationStatus[action] = "out-of-scope";
            scope.boundaries.set(`${name}\0${action}\0${INDIRECT_SIGNATURE_BOUNDARY}`, {
              from: name,
              relation: action,
              file: name,
              reason: INDIRECT_SIGNATURE_BOUNDARY,
            });
            continue;
          }
          const declared = [...(symbol.definitions ?? []), ...(symbol.declarations ?? [])];
          const projectImplementation = projectImplementationsOnly && action === "implementations";
          if (
            (action === "references" || projectImplementation) &&
            !allowGlobalReferenceQuery(declared.map((target) => scope.ownership.ownerOf(target.file).depth))
          ) {
            const reason = projectImplementation
              ? EXTERNAL_IMPLEMENTATION_BOUNDARY
              : EXTERNAL_REFERENCE_QUERY_BOUNDARY;
            symbol.capabilities[action] = "available";
            symbol.relationStatus[action] = "out-of-scope";
            if (projectImplementation)
              (symbol.relationReasons ??= {})[action] = "external-source-outside-index";
            scope.boundaries.set(`${name}\0${action}\0${reason}`, {
              from: name,
              relation: action,
              file: name,
              reason,
            });
            continue;
          }
          let captured;
          if (cached && Object.hasOwn(cached.relations, action)) captured = cached.relations[action];
          else if (parallel && Object.hasOwn(parallel, action)) captured = parallel[action];
          else if (action === "references" && definitions?.length) {
            const key = lspReferenceRequestKey(
              definitions,
              pythonImportedSyntaxPolicy ? (importedPythonLease?.context ?? pythonImportContext) : undefined,
            );
            if (!references.has(key))
              references.set(
                key,
                capturedQuery(
                  "textDocument/references",
                  { ...params, context: { includeDeclaration: true } },
                  name,
                ),
              );
            captured = await references.get(key);
          } else
            captured = await capturedQuery(
              `textDocument/${method}`,
              action === "references" ? { ...params, context: { includeDeclaration: true } } : params,
              name,
            );
          if (!Object.hasOwn(rawRecord.relations, action)) rawChanged = true;
          rawRecord.relations[action] = captured;
          const answer = await normalizePosition(captured, `textDocument/${method}`),
            raw = answer.value;
          if (action === "definitions") definitions = raw;
          if (
            action === "typeDefinitions" &&
            answer.status === "queried-empty" &&
            answer.reason?.startsWith("textDocument/typeDefinition: no type definition for ")
          )
            (symbol.relationReasons ??= {})[action] = "no-named-type-definition";
          if (answer.status === "failed") {
            symbol.capabilities[action] = "available";
            symbol.relationStatus[action] = "failed";
            (symbol.relationErrors ??= {})[action] = answer.failure;
            continue;
          }
          if (answer.status === "unsupported") {
            symbol.capabilities[action] = "unsupported";
            symbol.relationStatus[action] = "unsupported";
            if (action === "implementations" && answer.reason?.includes("is a const, not a type"))
              (symbol.relationReasons ??= {})[action] = "constant-has-no-implementation";
            continue;
          }
          if (action === "references" && Array.isArray(raw) && raw.length) {
            let id = referenceIdentities.get(raw);
            let answerKey;
            if (!id) {
              // Run-local URI keys still avoid mapping the same large answer
              // at every token. They are not emitted into static resources.
              answerKey = keyOf(raw.map((item) => keyOf(item)).sort());
              id = referenceAnswers.get(answerKey);
            }
            if (!id) {
              const items = [];
              for (const value of raw) items.push(...(await location(value, action, name)));
              const status = items.length
                ? "result"
                : raw.some((item) => !isTestSource(item.targetUri ?? item.uri ?? ""))
                  ? "out-of-scope"
                  : "queried-empty";
              // Physical file:// workspace locators belong to raw responses,
              // never delivered symbol identity. Admission above maps every
              // target to frozen file coordinates before naming this group.
              // This shares normalized results, not language-service queries.
              id = `lsp-references:${keyOf(
                "FrozenReferenceGroup/1",
                scope.identity,
                status,
                items.map((item) => keyOf(item)).sort(),
              )}`;
              referenceAnswers.set(answerKey, id);
              const group = {
                id,
                name: "References",
                kind: "reference-group",
                status: "partial",
                definitions: [],
                references: items,
                relationStatus: { references: status },
              };
              if (!referenceGroups.has(id)) {
                scope.charge("semanticBytes", Buffer.byteLength(JSON.stringify(group)), name);
                referenceGroups.set(id, group);
                symbols.push(group);
              }
            }
            referenceIdentities.set(raw, id);
            symbol.referenceSymbol = id;
            symbol.capabilities[action] = "available";
            symbol.relationStatus[action] = referenceGroups.get(id).relationStatus.references;
            continue;
          }
          for (const value of Array.isArray(raw) ? raw : raw ? [raw] : []) {
            symbol[action].push(...(await location(value, action, name)));
          }
          symbol.capabilities[action] = "available";
          const locations = Array.isArray(raw) ? raw : raw ? [raw] : [];
          symbol.relationStatus[action] = symbol[action].length
            ? "result"
            : locations.some((item) => !isTestSource(item.targetUri ?? item.uri ?? ""))
              ? "out-of-scope"
              : "queried-empty";
          if (
            symbol.relationStatus[action] === "out-of-scope" &&
            (projectImplementation ||
              locations.every((item) => {
                const uri = item.targetUri ?? item.uri;
                if (!uri?.startsWith("file:")) return false;
                const absolute = fileURLToPath(uri);
                const mapped = snapshot.externalLocations?.[absolute];
                return mapped
                  ? scope.ownership.ownerOf(mapped).depth > 0
                  : path.relative(directory, absolute).startsWith(".." + path.sep);
              }))
          )
            (symbol.relationReasons ??= {})[action] = "external-source-outside-index";
        }
        const ownDeclaration =
          !expands(name, token.start) &&
          [...symbol.definitions, ...symbol.declarations].some(
            (target) => target.file === name && target.start <= token.start && token.start < target.end,
          );
        for (const action of Object.keys(methods))
          for (const target of symbol[action]) {
            if (!allowImplementations && action !== "references") {
              if (target.file !== name)
                scope.boundaries.set(`${name}\0${action}\0${target.file}:${target.start}`, {
                  from: name,
                  relation: action,
                  file: target.file,
                  reason: INDIRECT_SIGNATURE_RECURSION_BOUNDARY,
                });
              continue;
            }
            const selfType =
              action === "typeDefinitions" &&
              [...symbol.definitions, ...symbol.declarations].some(
                (declared) =>
                  declared.file === target.file &&
                  declared.start === target.start &&
                  declared.end === target.end,
              );
            if (ownDeclaration && action !== "references" && (action !== "typeDefinitions" || selfType))
              deferTarget(target, action, name, token.start);
            else scope.target(target, action, name);
          }
        scope.charge(
          "semanticBytes",
          Buffer.byteLength(JSON.stringify(hover)) + Buffer.byteLength(JSON.stringify(symbol)),
          name,
        );
        if (
          Object.keys(methods).some(
            (action) =>
              symbol[action].length ||
              ["out-of-scope", "result", "failed"].includes(symbol.relationStatus[action]),
          )
        ) {
          symbols.push(symbol);
          occurrences.push({ ...token, symbol: symbol.id, role: "reference" });
        }
        // A narrower previous scope may have omitted a relation at this
        // position. Persist newly queried relations even when hover was reused.
        // Lexical candidate selection is not part of raw response identity.
        if (checkpoint && rawChanged) {
          await rawCache.set(checkpoint, token.start, rawRecord);
          if (++queried % 128 === 0) {
            await basicCheckpoints.checkpoint(checkpoint);
            console.error(`[${language}:scope] checkpoint ${name} · ${hovers.length} positions`);
          }
        }
      }
      if (checkpoint) await saveBasicCheckpoint(checkpoint);
      let importedDiagnostic;
      if (importedGoLease) {
        importedDiagnostic = await lsp.waitDiagnostics(
          uriFor(name),
          importedGoLease.documentVersion,
          configuration.diagnosticTimeoutMs ?? 60000,
        );
        if (importedDiagnostic.diagnostics.some((item) => item.severity === 1))
          throw Error(
            `${language}: diagnostics in leased imported syntax ${name}: ${JSON.stringify(importedDiagnostic.diagnostics)}`,
          );
      }
      if (opened.has(name)) {
        const diagnostic = await lsp.waitDiagnostics(
          uriFor(name),
          1,
          configuration.diagnosticTimeoutMs ?? 60000,
        );
        const assessed = nativeCompilationDiagnostics(
          configuration,
          diagnostic.diagnostics,
          await readFile(sourcePath(name), "utf8"),
        );
        compilation[name] = assessed.compilation;
        if (assessed.fatal.length)
          throw Error(`${language}: compiler diagnostics in ${name}: ${JSON.stringify(assessed.fatal)}`);
      } else
        contextualQueries[name] = {
          context: "imported-library",
          owner: scope.ownership.ownerOf(name).id,
          sourceHash: files[name].hash,
          ...(importedGoLease
            ? {
                syntaxCache: "leased-gopls-document",
                views: importedGoLease.views,
                diagnostics: importedDiagnostic.diagnostics,
              }
            : {}),
          ...(importedPythonLease
            ? {
                syntaxCache: pythonImportedSyntaxPolicy,
                syntaxContext: importedPythonLease.context,
                compilationStatus: importedPythonLease.compilationStatus,
                diagnostics: importedPythonLease.diagnostic,
                boundary:
                  "Frozen imported AST only; SDK diagnostics are retained, not authored compilation or a publication exception.",
              }
            : {}),
        };
      importedGoLease?.release();
      importedGoLease = null;
      releaseImportedPython();
    }
    if (digest(await readFile(server.command)) !== server.sha256)
      throw Error(`${language}: LSP server changed during indexing`);
    if ((await candidateToolDigest()) !== candidateDigest)
      throw Error(`${language}: candidate tooling changed during indexing`);
    // Per-document acknowledgements don't settle diagnostics from other open packages.
    if (goAuthoredAckUsed) await lsp.waitIdle(configuration.indexTimeoutMs ?? 600000);
    for (const name of opened) {
      const latest = lsp.diagnostic(uriFor(name));
      if (!latest) continue;
      const assessed = nativeCompilationDiagnostics(
        configuration,
        latest.diagnostics,
        await readFile(sourcePath(name), "utf8"),
      );
      compilation[name] = assessed.compilation;
      if (assessed.fatal.length)
        throw Error(`${language}: final compiler diagnostics in ${name}: ${JSON.stringify(assessed.fatal)}`);
    }
    if (serverErrors.length)
      throw Error(`${language}: workspace analysis failed: ${serverErrors.join("; ")}`);
    await basicCheckpoints?.flush();
    let readerAnswers;
    if (readerInputs) {
      readerCaptureActive = true;
      const { sources, policy, registry } = readerInputs;
      const beforeSave = healthyLspSeal(checkpointInputSeal(readerInputs.beforeSave), checkHealth);
      const byName = new Map([...sources.values()].map((source) => [source.name, source]));
      const pseudo = (name) =>
        language === "go" &&
        ["builtin/builtin.go", "unsafe/unsafe.go"].some(
          (relative) =>
            configuration.environment?.GOROOT &&
            sourcePath(name) === path.join(configuration.environment.GOROOT, "src", relative),
        );
      const selected = selectLspReaderFiles({
        policy,
        names,
        delivered: scope.delivered,
        hasSource: (name) => byName.has(name),
        ownerOf: (name) => scope.ownership.ownerOf(name),
        pseudo,
        admitted: admittedProjectSource,
      });
      if (selected.some(pseudo)) throw Error("Go builtin documentation has no standalone reader AST");
      const context = keyOf(
        LSP_READER_ABI,
        "external-semantic-policy/1",
        scope.externalPolicy,
        snapshot.digest,
        selected,
        policy,
        configuration.settings,
        configuration.initializationOptions,
        configuration.environment,
        configuration.module,
        server.sourceAsset?.sha256,
        queryImplementation,
        readerInputs.readerImplementation,
        ...(pythonImportedSyntaxPolicy ? [pythonImportedSyntaxPolicy, pythonImportContext] : []),
      );
      const timeout = configuration.requestTimeoutMs ?? 60000;
      const readerToolDigest = keyOf(
        server.sha256,
        server.sourceAsset?.sha256,
        readerInputs.readerImplementation,
        queryImplementation,
      );
      readerCache =
        configuration.queryCacheDirectory &&
        new LspReaderQueryCache(
          configuration.queryCacheDirectory,
          lspReaderRawCacheIdentity({
            queryImplementation,
            snapshot,
            language,
            configuration,
            ...(semanticIdentity ? { compilation: semanticIdentity.compilation } : {}),
            capabilities: initialized.capabilities,
          }),
          lsp,
          sources,
          beforeSave,
          registry,
          (_method, params) =>
            scope.charge("requests", 1, params.textDocument?.uri ?? params.item?.uri ?? "@reader"),
          { onInvalid: (event) => configuration.onProgress?.({ type: 2, ...event }) },
        );
      const ensureOpen = async (params) => {
        const uri = params.textDocument?.uri ?? params.item?.uri;
        if (!uri) releaseImportedPython(); // workspace queries use authored-only AST context
        const source = registry.lookup(uri);
        if (
          source &&
          (selected.includes(source.name) ||
            (pythonImportedSyntaxPolicy && scope.ownership.ownerOf(source.name).depth > 0))
        )
          await open(source.name);
      };
      const sourceAdapter =
        language === "java"
          ? jdtReaderSources({
              sources,
              preflight: preflightJavaSource,
              sourceUri: uriFor,
              isLibrary: (name) =>
                externalPaths.has(name) && !sourcePath(name).startsWith(workspaceRoot + path.sep),
            })
          : null;
      const workspaceSymbols = await nativeWorkspaceSymbolPlanFor(configuration);
      const workspaceSymbolPlan = workspaceSymbols?.plan;
      const readerDiagnosticBoundary = async (name) => {
        await open(name);
        if (importedPythonLeaseFile === name)
          return { reason: "imported-python-sdk-not-compiled", context: importedPythonLease.context };
        if (!opened.has(name) && importedGoLeaseFile !== name && scope.ownership.ownerOf(name).depth > 0)
          return { reason: "imported-library-not-diagnostic-document" };
        return null;
      };
      const adapter = offlineReaderAdapter(configuration);
      const hierarchyRangePolicy =
        language === "go"
          ? "gopls-identifier-range/1"
          : language === "python"
            ? "pyright-identifier-range/1"
            : language === "java"
              ? "jdt-enclosing-range/1"
              : "lsp-enclosing-range";
      // Keep the existing portable identity for authenticated compilation
      // contexts. Other registered services bind the exact local collection,
      // including build inputs and source paths, to their closed transcript.
      const rawIdentity = semanticIdentity
        ? keyOf(
            "complete-raw-reader-plan/1",
            semanticIdentity.compilation.identity,
            semanticIdentity.queryPlan.identity,
            selected,
            policy,
            initialized.capabilities,
            workspaceSymbols?.strategy ?? null,
          )
        : adapter?.portable === false
          ? keyOf(
              "complete-local-reader-plan/1",
              context,
              readerToolDigest,
              language,
              directory,
              server.command,
              server.args,
              seeds,
              configuration.scope,
              configuration.projectBuildFiles,
              configuration.derivedCriticalInputs,
              snapshot.externalLocations,
              initialized.capabilities,
              workspaceSymbols?.strategy ?? null,
            )
          : null;
      const collectReader = (overrides) =>
        collectLspReaderFeatures({
          session: lsp,
          ...(workspaceSymbolPlan
            ? { workspaceSymbolPlan, workspaceSymbolStrategy: workspaceSymbols.strategy }
            : {}),
          sources,
          hierarchyRangePolicy,
          sourceRegistry: registry,
          ...(sourceAdapter
            ? {
                prepareSources: sourceAdapter.prepare,
                resolveResponse: sourceAdapter.response,
                sourceBoundary: sourceAdapter.boundary,
              }
            : {}),
          names: selected,
          context,
          toolDigest: readerToolDigest,
          beforeSave,
          signal: configuration.signal,
          onRaw: configuration.onReaderRaw,
          requestRecord: async (method, params, options) => {
            await ensureOpen(params);
            if (readerCache) return readerCache.request(method, params, { ...options, timeout });
            scope.charge("requests", 1, params.textDocument?.uri ?? params.item?.uri ?? "@reader");
            const record = await requestLspReaderRecord(lsp, method, params, timeout);
            try {
              await beforeSave();
            } catch (error) {
              throw preserveReaderCapture(error, record.capture);
            }
            return record;
          },
          diagnostics: async (uri) => {
            await ensureOpen({ textDocument: { uri } });
            const version =
              importedGoLease && uri === uriFor(importedGoLeaseFile) ? importedGoLease.documentVersion : 1;
            return lsp.waitDiagnostics(uri, version, configuration.diagnosticTimeoutMs ?? 60000);
          },
          diagnosticBoundary: readerDiagnosticBoundary,
          finishFile: async (name) => {
            await readerCache?.finishFile(name);
            importedGoLease?.release();
            importedGoLease = null;
            releaseImportedPython();
          },
          ...(policy.limits ? { limits: policy.limits } : {}),
          ...(policy.highlightOffsets ? { highlightOffsets: policy.highlightOffsets } : {}),
          ...overrides,
        });
      readerAnswers = await cachedCompleteReader(
        {
          cache: configuration.queryCacheDirectory,
          context,
          toolDigest: readerToolDigest,
          sources,
          beforeSave,
        },
        () =>
          rawIdentity
            ? cachedRawLspReader(
                {
                  cache: configuration.queryCacheDirectory,
                  identity: rawIdentity,
                  sources,
                  capabilities: initialized.capabilities,
                  beforeSave,
                  diagnosticBoundary: readerDiagnosticBoundary,
                },
                collectReader,
              )
            : collectReader({}),
      );
      if (readerCache) readerAnswers.cache = { ...readerCache.counters };
      if (rawIdentity && configuration.queryCacheDirectory) {
        // Legacy normalized caches may predate raw recording. They remain
        // usable as-is, but cannot claim workspace-free re-normalization.
        try {
          const recipe = await offlineReaderRecipe(configuration.queryCacheDirectory, rawIdentity, {
            configuration,
            normalization: {
              context,
              toolDigest: readerToolDigest,
              names: selected,
              hierarchyRangePolicy,
              ...(policy.limits ? { limits: policy.limits } : {}),
              ...(policy.highlightOffsets ? { highlightOffsets: policy.highlightOffsets } : {}),
            },
          });
          if (recipe) readerAnswers.offlineNormalization = recipe;
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
      readerAnswers.upstream = { language, version: server.version, sha256: server.sha256 };
      await beforeSave({ full: true });
    }
    if (serverErrors.length)
      throw Error(`${language}: workspace analysis failed during reader capture: ${serverErrors.join("; ")}`);
    const caps = initialized.capabilities;
    const result = {
      version: 1,
      projectionFormat: "position-relations/shared-references-1",
      ...(rawCache
        ? {
            rawCapture: {
              format: "lsp-response/1",
              identity: rawCache.identity,
              ...(semanticIdentity
                ? {
                    sourceSnapshot: { identity: semanticIdentity.source.identity, proof: rawSource },
                    compilationContext: {
                      identity: semanticIdentity.compilation.identity,
                      proof: rawContext,
                    },
                    queryPlan: { identity: semanticIdentity.queryPlan.identity, proof: rawPlan },
                    bindings: rawBinding,
                  }
                : {}),
            },
          }
        : {}),
      backend: `${language}-lsp/${server.version ?? "locked"}/2`,
      toolDigest: keyOf(server.sha256, candidateDigest, scope.identity),
      files: Object.fromEntries(
        [...scope.delivered].sort().map((name) => [
          name,
          {
            ...files[name],
            semanticScope: {
              ...scope.metadata(name),
              ...(positionFailuresByFile.has(name)
                ? {
                    queryFailures: positionFailuresByFile.get(name),
                  }
                : {}),
              ...(contextualQueries[name] ? { analysisContext: contextualQueries[name].context } : {}),
            },
          },
        ]),
      ),
      compiled: Object.keys(compilation).sort(),
      compilation,
      contextualQueries,
      symbols,
      occurrences,
      hovers,
      closure: {
        ...scope.report(),
        ...(positionFailures.size
          ? {
              positionFailures: [...positionFailures.values()],
            }
          : {}),
      },
      dependencies: [],
      unresolved: 0,
      dynamic: [],
      diagnostics: [],
      reportedDiagnostics: lsp.diagnostics,
      capabilities: Object.fromEntries(
        [...new Set([...scope.ranges.keys()].map((name) => files[name].language))].map((fileLanguage) => [
          fileLanguage,
          {
            definition: caps.definitionProvider ? "dynamic" : "not-applicable",
            declaration: caps.declarationProvider ? "dynamic" : "not-applicable",
            references: caps.referencesProvider ? "dynamic" : "not-applicable",
            ...(caps.typeDefinitionProvider ? { typeDefinition: "dynamic" } : {}),
            ...(caps.implementationProvider ? { implementation: "dynamic" } : {}),
            ...(caps.hoverProvider ? { hover: "dynamic" } : {}),
          },
        ]),
      ),
    };
    const delivered = readerAnswers
      ? attachLspReaderDelivery(result, readerAnswers, readerInputs.sources)
      : result;
    if (readerInputs) await readerInputs.beforeSave({ full: true });
    await queryJournal?.flush();
    readerCacheCompleted = true;
    return delivered;
  } catch (error) {
    // Workspace failures often report only an exit code through progress.
    // Preserve the bounded native stderr and exact launch context in the same
    // serialized failure channel as RPC errors; never replace their evidence.
    if (error instanceof Error && !error.lspFailure)
      error.lspFailure = {
        kind: "collection",
        language,
        command: server.command,
        args: server.args ?? [],
        directory: workspaceRoot,
        health: [...serverErrors],
        stderr: lsp.stderr,
      };
    throw error;
  } finally {
    parser.close();
    if (queryJournal) {
      queryJournal.discard();
      console.error(`[${language}:raw-rpc-journal] ${JSON.stringify(queryJournal.stats)}`);
    }
    if (basicCheckpoints) {
      basicCheckpoints.discard();
      console.error(`[${language}:checkpoints] ${JSON.stringify(basicCheckpoints.stats)}`);
    }
    importedGoLease?.release();
    releaseImportedPython();
    // Do not persist raw basic-query tails from finally. Failed/cancelled
    // captures discard uncommitted records; earlier sealed checkpoints remain.
    try {
      await readerCache?.dispose({ completed: readerCacheCompleted });
    } finally {
      await lsp.close();
    }
  }
}
