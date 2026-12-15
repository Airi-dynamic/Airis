/** Common reader capture over the existing frozen clangd process/context. */
import { fileURLToPath, pathToFileURL } from "node:url";
import { lspReaderPolicy } from "../lsp/reader/symbols-lsp-reader-native.mjs";
import { collectLspReaderFeatures, lspReaderSource } from "../lsp/reader/symbols-lsp-reader.mjs";
import { FrozenLspSources } from "../lsp/symbols-lsp-sources.mjs";
import { LspReaderQueryCache } from "../lsp/reader/symbols-lsp-reader-cache.mjs";
import { cachedCompleteReader } from "../reader/symbols-reader-complete-cache.mjs";
import { digest, keyOf } from "../../storage/content-identity.mjs";
import { projectOwnership, semanticFileInScope, isTestSource } from "../symbols-scope.mjs";
import { ClangdReaderSessions } from "./symbols-clangd-reader-sessions.mjs";
import { isolatedClangdReaderContract } from "./clangd17-reader-contract.mjs";
import { cachedRawLspReader } from "../lsp/reader/symbols-lsp-reader-replay.mjs";
import { cachedRawReaderEntries } from "../lsp/reader/symbols-lsp-reader-entries.mjs";
import { readerCaptureImplementationFingerprint } from "../reader/symbols-reader-implementation.mjs";
import { withNativeReaderUnits } from "../reader/symbols-reader-units.mjs";

export function clangdReaderEntryContext({
  nativeContext,
  snapshot,
  toolDigest,
  policy,
  capabilities,
  contract,
}) {
  if (!/^[a-f0-9]{64}$/u.test(nativeContext ?? "")) throw Error("missing sealed native reader context");
  // Query positions are plans, not native semantic inputs. Closed transcript
  // matching restarts only the entry whose request sequence actually changes.
  const { files, limits, highlightOffsets, ...entryPolicy } = policy;
  return keyOf(
    "clangd-native-reader-entries/1",
    nativeContext,
    snapshot,
    toolDigest,
    entryPolicy,
    capabilities,
    contract,
  );
}

export async function collectClangdReaderFeatures({
  cache,
  session,
  configuration,
  snapshot,
  selected,
  fileUri,
  load,
  open,
  beforeSave,
  toolDigest,
  nativeContext,
  request,
  createFileSession,
  beforeReaderRequest,
  readerLookahead = 0,
}) {
  const policy = lspReaderPolicy(configuration);
  if (!policy) return null;
  const sources = new Map();
  const ownership = projectOwnership(snapshot, configuration.scope);
  const limit = configuration.scope?.enforceBudget ? configuration.scope.limits?.sourceBytes : undefined;
  let bytes = 0;
  for (const [name, file] of Object.entries(snapshot.files).sort()) {
    if (!["c", "cpp", "c/c++"].includes(file.language)) continue;
    if (isTestSource(name, file)) continue;
    if (configuration.scope?.deliveryPolicy === "frozen-targets") ownership.ownerOf(name);
    else if (!semanticFileInScope(snapshot, name, configuration.scope, ownership)) continue;
    bytes += file.bytes;
    if (limit !== undefined && bytes > limit)
      throw Error("clangd reader frozen source pool exceeds source budget");
    const source = await load(name);
    if (digest(source.text) !== file.hash) throw Error("clangd reader source differs from snapshot: " + name);
    sources.set(
      fileURLToPath(fileUri(name)),
      Object.assign(lspReaderSource(name, source.text, file.hash), { language: file.language }),
    );
  }
  const physicalByName = new Map([...sources].map(([absolute, source]) => [source.name, absolute]));
  const aliases = Object.entries(snapshot.externalLocations ?? {})
    .filter(([absolute, name]) => physicalByName.has(name) && physicalByName.get(name) !== absolute)
    .map(([absolute, name]) => ({
      uri: pathToFileURL(absolute).href,
      file: name,
      hash: snapshot.files[name].hash,
      kind: "snapshot-path-alias",
    }));
  const registry = new FrozenLspSources(sources, aliases);
  const names = policy.files ?? selected;
  if (names.some((name) => !registry.byName.has(name))) throw Error("clangd reader selection is not frozen");
  const implementation = await readerCaptureImplementationFingerprint({ clangd: configuration });
  const readerToolDigest = keyOf(toolDigest, implementation);
  const isolated = typeof createFileSession === "function";
  if (isolated && !/^[a-f0-9]{64}$/u.test(nativeContext ?? ""))
    throw Error("isolated reader entries require the sealed native compilation/query context");
  const contract = isolated ? isolatedClangdReaderContract(configuration) : null;
  const pool = isolated
    ? new ClangdReaderSessions({
        capabilities: session.capabilities,
        names,
        registry,
        create: createFileSession,
        beforeRequest: beforeReaderRequest,
        lookahead: readerLookahead,
      })
    : null;
  const context = keyOf(
    isolated ? "clangd-common-reader/3-isolated-native" : "clangd-common-reader/1",
    snapshot.digest,
    toolDigest,
    configuration,
    names,
    contract,
    nativeContext ?? null,
  );
  const querySession = pool ?? {
    request: (method, params, timeout) =>
      request(
        method,
        params,
        registry.lookup(params.textDocument?.uri ?? params.item?.uri)?.name ?? "@reader",
        timeout,
      ),
  };
  const queryCache = cache
    ? new LspReaderQueryCache(
        cache,
        keyOf(
          isolated ? "clangd-reader-raw/3-isolated-native" : "clangd-reader-raw/1",
          snapshot.digest,
          toolDigest,
          session.capabilities,
          nativeContext ?? null,
        ),
        querySession,
        sources,
        beforeSave,
        registry,
      )
    : null;
  try {
    const diagnosticBoundary = async (name) =>
      names.includes(name) ? null : { reason: "dependency-reader-diagnostics-not-collected" };
    // Same native context, per-main-file issuer and search inventory; only the
    // requested entry set is omitted. The workspace entry includes its actual
    // first-file issuer, so prepending a file cannot reuse the wrong catalog.
    const entryContext = isolated
      ? clangdReaderEntryContext({
          nativeContext,
          snapshot: snapshot.digest,
          toolDigest,
          policy,
          capabilities: session.capabilities,
          contract,
        })
      : null;
    const collect = (overrides) => {
      const input = {
        session,
        sources,
        sourceRegistry: registry,
        names,
        context,
        toolDigest: readerToolDigest,
        beforeSave,
        ...(isolated ? { nativeEntryContext: entryContext } : {}),
        ...(policy.limits ? { limits: policy.limits } : {}),
        ...(policy.highlightOffsets ? { highlightOffsets: policy.highlightOffsets } : {}),
        ...(contract
          ? {
              hierarchyTraversalPolicy: contract.hierarchyTraversalPolicy,
              hierarchyRangePolicy: contract.hierarchyRangePolicy,
              hierarchyMethodSupport: contract.hierarchyMethodSupport,
              hierarchyMethodCoverage: contract.hierarchyMethodCoverage,
              hierarchyIdentityPolicy: contract.hierarchyIdentityPolicy,
              hierarchyContinuationPolicy: contract.hierarchyContinuationPolicy,
            }
          : {}),
        requestRecord: async (method, params, options) => {
          const source = registry.lookup(params.textDocument?.uri ?? params.item?.uri);
          if (source && !isolated) await open(source.name);
          if (queryCache) return queryCache.request(method, params, options);
          if (isolated) {
            const { requestLspReaderRecord } = await import("../lsp/reader/symbols-lsp-reader-response.mjs");
            return requestLspReaderRecord(pool, method, params);
          }
          return { response: await request(method, params, source?.name ?? "@reader"), reused: false };
        },
        diagnostics: async (uri) => {
          const source = registry.lookup(uri);
          if (!isolated) await open(source.name);
          return (pool ?? session).waitDiagnostics(uri, 1, configuration.queryTimeoutMs ?? 120000);
        },
        diagnosticBoundary,
        finishFile: async (name) => {
          await queryCache?.finishFile(name);
          await pool?.finishFile(name);
        },
        ...overrides,
      };
      if (!isolated || !cache) return collectLspReaderFeatures(input);
      return withNativeReaderUnits(
        cache,
        (entryCache) =>
          cachedRawReaderEntries(
            {
              cache,
              context: entryContext,
              sources,
              capabilities: session.capabilities,
              names,
              beforeSave,
              lookahead: readerLookahead,
              importTranscript: overrides.rawTranscriptReplay === true,
              transport: {
                requestRecord: input.requestRecord,
                diagnostics: input.diagnostics,
                diagnosticBoundary: input.diagnosticBoundary,
                finishFile: input.finishFile,
                prefetch: (name) => pool.prefetch(name),
              },
              discardEntry: (name) => pool.finishFile(name),
              onEvent: (event) => console.error("[symbols:reader-entry] " + JSON.stringify(event)),
            },
            (transport) =>
              collectLspReaderFeatures({
                ...input,
                ...transport,
                entryCache,
                replayAllEntries: overrides.rawTranscriptReplay === true,
              }),
          ),
        { deferRaw: true },
      );
    };
    const answers = await cachedCompleteReader(
      { cache, context, toolDigest: readerToolDigest, sources, beforeSave },
      () =>
        isolated
          ? cachedRawLspReader(
              {
                cache,
                identity: keyOf(
                  "clangd-complete-raw-reader-plan/2",
                  nativeContext,
                  snapshot.digest,
                  toolDigest,
                  names,
                  policy,
                  session.capabilities,
                  contract,
                ),
                sources,
                capabilities: session.capabilities,
                beforeSave,
                diagnosticBoundary,
              },
              collect,
            )
          : collect({}),
    );
    if (answers.completeCache?.status === "hit" && answers.entryReplay) {
      answers.originalEntryReplay = answers.originalEntryReplay ?? answers.entryReplay;
      answers.entryReplay = {
        status: "not-executed-normalized-cache-hit",
        executedEntries: 0,
        replayedEntries: 0,
        delegatedRequests: 0,
        replayedRequests: 0,
        delegatedDiagnostics: 0,
        replayedDiagnostics: 0,
        planRestarts: 0,
        inventoryFiles: sources.size,
      };
    }
    if (answers.completeCache?.status === "hit" && answers.normalizedEntryWork) {
      answers.originalNormalizedEntryWork =
        answers.originalNormalizedEntryWork ?? answers.normalizedEntryWork;
      answers.normalizedEntryWork = {
        status: "not-executed-normalized-cache-hit",
        executedUnits: 0,
        reusedUnits: 0,
        normalizedRequests: 0,
        retainedRequests: 0,
      };
    }
    if (queryCache) answers.cache = { ...queryCache.counters };
    if (answers.completeCache?.status === "hit" && answers.normalizedProjectionWork) {
      answers.originalNormalizedProjectionWork =
        answers.originalNormalizedProjectionWork ?? answers.normalizedProjectionWork;
      answers.normalizedProjectionWork = {
        status: "not-executed-normalized-cache-hit",
        executedUnits: 0,
        reusedUnits: 0,
        executedSections: 0,
        reusedSections: 0,
        encodedRecords: 0,
        reusedRecords: 0,
        encodedBytes: 0,
      };
    }
    answers.upstream = { language: "cpp", version: configuration.toolVersion, toolDigest };
    if (contract) answers.isolatedNativeContract = contract;
    await beforeSave({ full: true });
    await queryCache?.dispose({ completed: true });
    return { answers, sources };
  } catch (error) {
    await queryCache?.dispose();
    throw error;
  } finally {
    await pool?.close();
  }
}
