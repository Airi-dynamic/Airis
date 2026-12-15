/** Production opt-in policy and frozen target delivery for common LSP readers. */
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { digest, keyOf } from "../../../storage/content-identity.mjs";
import { sealInputs } from "../../providers/symbols-input-seal.mjs";
import { isTestSource, projectOwnership, semanticFileInScope } from "../../symbols-scope.mjs";
import { relativePath } from "../../symbols-contract.mjs";
import { lspReaderSource } from "../symbols-lsp-source-coordinates.mjs";
import { FrozenLspSources } from "../symbols-lsp-sources.mjs";
import { selectedWorkspaceSymbolPlanFiles } from "../../workspace/workspace-symbol-plan-files.mjs";

export function supportsLspSource(language, sourceLanguage) {
  return (language === "vue" ? ["vue", "typescript", "javascript"] : [language]).includes(sourceLanguage);
}

export function lspReaderPolicy(configuration) {
  const value = configuration.options?.readerFeatures;
  if (value === undefined || value === false) return null;
  if (value !== true && (!value || Array.isArray(value) || typeof value !== "object"))
    throw Error("invalid LSP reader feature configuration");
  const policy = value === true ? {} : value;
  if (Object.keys(policy).some((name) => !["files", "limits", "highlightOffsets"].includes(name)))
    throw Error("unknown LSP reader feature configuration");
  if (policy.files !== undefined) {
    if (
      !Array.isArray(policy.files) ||
      !policy.files.length ||
      new Set(policy.files).size !== policy.files.length
    )
      throw Error("invalid LSP reader file selection");
    for (const name of policy.files) relativePath(name, "LSP reader file");
  }
  return { ...policy, limits: configuredReaderLimits(configuration.scope, policy.limits) };
}

/** Workspace symbol catalog length is part of the delivered feature. The
 * other fields are cumulative work meters unless explicitly used for audit. */
export function configuredReaderLimits(scope, limits) {
  if (scope?.enforceBudget === true || !limits) return limits;
  return limits.symbols === undefined ? undefined : { symbols: limits.symbols };
}

/** Default reader work belongs to authored project files, not the delivered SDK. */
export function selectLspReaderFiles({ policy, names, delivered, hasSource, ownerOf, pseudo, admitted }) {
  if (policy.files) return policy.files.filter(admitted);
  return [...new Set([...names, ...delivered])]
    .filter((name) => hasSource(name) && ownerOf(name).depth === 0 && !pseudo(name) && admitted(name))
    .sort();
}

export async function prepareLspReaderInputs({ configuration, snapshot, sourcePath, language }) {
  const policy = lspReaderPolicy(configuration);
  if (!policy) return null;
  const inputs = Object.entries(snapshot.files).filter(([name, file]) => !isTestSource(name, file));
  // The same frozen compiler can be mounted at a new path on every build.
  // Seal the actual files, but identify the reader by module name and bytes.
  const modulePath = (name) => fileURLToPath(new URL("../../../" + name, import.meta.url));
  const implementation = await Promise.all(
    [
      "symbols/symbols-scope.mjs",
      "symbols/lsp/symbols-lsp-native.mjs",
      "symbols/lsp/symbols-lsp-position-reader.mjs",
      "symbols/go/go-project-build-files.mjs",
      "symbols/providers/symbols-native.mjs",
      "symbols/typescript/symbols-vue-context.mjs",
      "symbols/lsp/symbols-lsp-sources.mjs",
      "symbols/java/symbols-jdt-reader-sources.mjs",
      "symbols/java/symbols-jdt-source-preflight.mjs",
      "symbols/lsp/symbols-lsp.mjs",
      "symbols/lsp/symbols-lsp-errors.mjs",
      "symbols/lsp/symbols-lsp-position-response.mjs",
      "symbols/symbols-semantic-identity.mjs",
      "symbols/lsp/symbols-lsp-health.mjs",
      "symbols/lsp/symbols-lsp-cache-identity.mjs",
      "symbols/lsp/reader/symbols-lsp-reader.mjs",
      "symbols/lsp/symbols-lsp-source-coordinates.mjs",
      "symbols/lsp/reader/symbols-lsp-reader-response.mjs",
      "symbols/lsp/reader/symbols-lsp-reader-evidence.mjs",
      "symbols/lsp/reader/symbols-lsp-reader-native.mjs",
      "symbols/lsp/reader/symbols-lsp-reader-cache.mjs",
      "symbols/lsp/reader/symbols-lsp-reader-replay.mjs",
      "symbols/reader/symbols-reader-complete-cache.mjs",
      "symbols/workspace/native-workspace-symbol-plan.mjs",
      "symbols/providers/symbols-input-seal.mjs",
      "semantic/article/semantic-checkpoint-transaction.mjs",
      "symbols/symbols-mapping.mjs",
      "symbols/providers/symbols-query-cache.mjs",
      ...selectedWorkspaceSymbolPlanFiles([configuration]),
      ...(language === "python" ? ["symbols/python/python-imported-syntax-lease.mjs"] : []),
      ...(language === "go" ? ["symbols/go/gopls-file-batch.mjs", "symbols/go/gopls-workspace.mjs"] : []),
    ].map(async (name) => [name, digest(await readFile(modulePath(name)))]),
  );
  const critical = [
    [configuration.server.command, configuration.server.sha256],
    ...implementation.map(([name, hash]) => [modulePath(name), hash]),
  ];
  critical.push(...(configuration.derivedCriticalInputs ?? []));
  if (configuration.server.sourceAsset) {
    const asset = configuration.server.sourceAsset;
    critical.push([
      path.resolve(fileURLToPath(new URL("../../../../../", import.meta.url)), asset.path),
      asset.sha256,
    ]);
  }
  const modfile = /(?:^|\s)-modfile=([^\s]+)/u.exec(configuration.environment?.GOFLAGS ?? "")?.[1];
  if (modfile) {
    for (const filename of [modfile, modfile.replace(/\.mod$/u, ".sum")])
      critical.push([filename, digest(await readFile(filename))]);
  }
  const beforeSave = await sealInputs([
    ...inputs.map(([name, file]) => [sourcePath(name), file.hash]),
    ...Object.entries(snapshot.externalLocations ?? {})
      .filter(([, name]) => snapshot.files[name] && !isTestSource(name, snapshot.files[name]))
      .map(([absolute, name]) => [absolute, snapshot.files[name].hash]),
    ...critical,
  ]);
  // Whole frozen service language pool supplies real cross-file identities, not just
  // excerpt/window models. Other languages and excluded test contexts stay out.
  const sources = new Map();
  const ownership = projectOwnership(snapshot, configuration.scope);
  const deliveryPolicy = configuration.scope?.deliveryPolicy ?? "semantic-scope";
  if (!["semantic-scope", "frozen-targets"].includes(deliveryPolicy))
    throw Error("invalid semantic deliveryPolicy");
  let bytes = 0;
  const limit = configuration.scope?.enforceBudget ? configuration.scope.limits?.sourceBytes : undefined;
  for (const [name, file] of inputs) {
    if (!supportsLspSource(language, file.language)) continue;
    // A returned hierarchy edge needs frozen bytes, not permission to query the
    // target's tokens. Match SemanticScope.admitTarget instead of discarding a
    // transitive dependency that the service actually returned. This does not
    // add that dependency to selected reader files or expand its hierarchy.
    if (deliveryPolicy === "frozen-targets") ownership.ownerOf(name);
    else if (!semanticFileInScope(snapshot, name, configuration.scope, ownership)) continue;
    bytes += file.bytes;
    if (limit !== undefined && bytes > limit)
      throw Error("LSP reader source pool exceeds frozen delivery budget");
    const absolute = sourcePath(name),
      data = await readFile(absolute);
    if (digest(data) !== file.hash) throw Error(`LSP reader source changed: ${name}`);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
    // Spreading the source evaluates its fullRange getter and eagerly builds
    // every SDK coordinate map. Preserve the lazy source object itself.
    sources.set(absolute, Object.assign(lspReaderSource(name, text, file.hash), { language: file.language }));
  }
  if (
    policy.files?.some(
      (name) =>
        ![...sources.values()].some((source) => source.name === name) ||
        !semanticFileInScope(snapshot, name, configuration.scope, ownership),
    )
  )
    throw Error("LSP reader selection is not frozen in this language context");
  const aliases = [];
  const byName = new Map([...sources.values()].map((source) => [source.name, source]));
  for (const [absolute, name] of Object.entries(snapshot.externalLocations ?? {})) {
    const source = byName.get(name);
    if (source && absolute !== sourcePath(name))
      aliases.push({
        uri: pathToFileURL(absolute).href,
        file: name,
        hash: source.hash,
        kind: "snapshot-path-alias",
      });
  }
  return {
    policy,
    sources,
    registry: new FrozenLspSources(sources, aliases),
    beforeSave,
    implementation: keyOf(implementation),
    readerImplementation: keyOf(
      implementation.filter(
        ([name]) =>
          ![
            "symbols-lsp-native.mjs",
            "symbols-lsp-position-reader.mjs",
            "gopls-workspace.mjs",
            "symbols-native.mjs",
            "symbols-lsp-reader-cache.mjs",
            "symbols-query-cache.mjs",
          ].includes(path.basename(name)),
      ),
    ),
  };
}

export function attachLspReaderDelivery(result, answers, sources) {
  const pool = new Map([...sources.values()].map((source) => [source.name, source]));
  const required = new Set(Object.keys(answers.files));
  function collect(value) {
    if (Array.isArray(value)) {
      for (const item of value) collect(item);
      return;
    }
    if (!value || typeof value !== "object") return;
    if (Object.hasOwn(value, "file")) required.add(value.file);
    for (const [name, item] of Object.entries(value)) if (name !== "file") collect(item);
  }
  collect(answers.files);
  collect(answers.workspaceSymbols);
  collect(answers.hierarchy);
  const sourceOnly = [];
  for (const name of [...required].sort()) {
    if (result.files[name]) continue;
    const source = pool.get(name);
    if (!source || answers.sourceIdentities[name]?.hash !== source.hash)
      throw Error(`LSP reader target is not frozen: ${name}`);
    if (
      result.closure.limits.sourceBytes != null &&
      result.closure.totals.sourceBytes + source.bytes > result.closure.limits.sourceBytes
    )
      throw Error("LSP reader target closure exceeds delivery budget");
    result.closure.totals.sourceBytes += source.bytes;
    result.files[name] = {
      text: source.text,
      hash: source.hash,
      language: source.language,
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
  answers.delivery = {
    referencedFiles: [...required].sort(),
    sourceOnly,
    boundary: "Only exact frozen source added; position-query and compiled-file coverage unchanged",
  };
  result.readerFeatures = answers;
  return result;
}
