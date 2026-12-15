/** Pure normalization stage: authenticated CAS -> reader graph. No language
 * service, compiler workspace, cache discovery or publication admission.
 * Caller supplies the exact raw identity and normalization request; missing
 * evidence is an error, never a silent live-service fallback.
 */
import { offlineReaderAdapter } from "../lsp/symbols-lsp-cache-identity.mjs";
import path from "node:path";
import { digest, keyOf } from "../../storage/content-identity.mjs";
import { relativePath, hash } from "../symbols-contract.mjs";
import { readRawQueryObject } from "../../storage/query/raw-query-codec.mjs";
import { readerReplay } from "../lsp/reader/symbols-lsp-reader-replay.mjs";
import { collectLspReaderFeatures, lspReaderSource } from "../lsp/reader/symbols-lsp-reader.mjs";
import { capturedWorkspaceSymbolPlan } from "../workspace/captured-workspace-symbol-plan.mjs";

export async function normalizeOfflineReader({
  store,
  reference,
  identity,
  configuration,
  normalization,
  signal,
  maxSourceBytes = 512 * 1024 ** 2,
  maxSourceFiles = 100000,
}) {
  hash(identity);
  hash(normalization?.context);
  hash(normalization?.toolDigest);
  if (
    !Number.isSafeInteger(maxSourceBytes) ||
    maxSourceBytes < 1 ||
    !Number.isSafeInteger(maxSourceFiles) ||
    maxSourceFiles < 1
  )
    throw Error("invalid offline reader source budget");
  const adapter = offlineReaderAdapter({
    ...configuration,
    // Historical Go transcripts predate the explicit protocol field.
    ...(configuration?.backend === "go" ? { protocol: configuration.protocol ?? "lsp" } : {}),
  });
  if (!adapter || adapter.language !== configuration.language)
    throw Error("offline reader requires a registered language adapter");
  const allowed = new Set([
    "context",
    "toolDigest",
    "names",
    "hierarchyRangePolicy",
    "limits",
    "highlightOffsets",
    "workspaceSymbolStrategy",
  ]);
  if (Object.keys(normalization).some((key) => !allowed.has(key)))
    throw Error("unknown offline normalization input");
  const started = performance.now(),
    raw = await readRawQueryObject(store, reference);
  if (raw?.schema !== "CompleteRawLspReader/1" || raw.identity !== identity || !Array.isArray(raw.bindings))
    throw Error("offline reader raw identity mismatch");
  if (raw.bindings.length > maxSourceFiles) throw Error("offline reader source-count budget exceeded");
  const names = new Set();
  let total = 0;
  for (const row of raw.bindings) {
    relativePath(row.name, "offline reader source");
    hash(row.hash);
    if (names.has(row.name) || !Number.isSafeInteger(row.bytes) || row.bytes < 0)
      throw Error("invalid offline reader source inventory");
    names.add(row.name);
    total += row.bytes;
    if (total > maxSourceBytes) throw Error("offline reader source-byte budget exceeded");
  }
  if (
    !Array.isArray(normalization.names) ||
    !normalization.names.length ||
    new Set(normalization.names).size !== normalization.names.length ||
    normalization.names.some((name) => !names.has(name))
  )
    throw Error("invalid offline reader selected sources");
  const sources = new Map(),
    loaded = new Array(raw.bindings.length);
  let cursor = 0;
  // Bounded independent byte reads; preserve the original inventory ordering.
  await Promise.all(
    Array.from({ length: Math.min(8, raw.bindings.length) }, async () => {
      for (;;) {
        signal?.throwIfAborted();
        const i = cursor++,
          row = raw.bindings[i];
        if (!row) return;
        const bytes = await store.get(row.hash);
        if (!bytes || bytes.length !== row.bytes || digest(bytes) !== row.hash) {
          const error = Error("offline reader frozen source missing or corrupt: " + row.name);
          error.code = "READER_SOURCE_UNAVAILABLE";
          error.source = { name: row.name, hash: row.hash };
          throw error;
        }
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        loaded[i] = Object.assign(lspReaderSource(row.name, text, row.hash), {
          language: row.language ?? configuration.language,
        });
      }
    }),
  );
  // These are protocol identities only; no path under this root is read/created.
  for (let i = 0; i < raw.bindings.length; i++)
    sources.set(path.join("/__docs_frozen_reader__", raw.bindings[i].name), loaded[i]);
  const sourceLoadMs = performance.now() - started;
  const { finish, ...transport } = readerReplay(raw, { identity, sources, capabilities: raw.capabilities });
  const workspaceSymbols = await capturedWorkspaceSymbolPlan(
    configuration,
    raw.raw,
    normalization.workspaceSymbolStrategy,
  );
  const workspaceSymbolPlan = workspaceSymbols?.plan;
  signal?.throwIfAborted();
  const features = await collectLspReaderFeatures({
    ...normalization,
    sources,
    signal,
    beforeSave: async () => {
      signal?.throwIfAborted();
    },
    ...(workspaceSymbolPlan
      ? { workspaceSymbolPlan, workspaceSymbolStrategy: workspaceSymbols.strategy }
      : {}),
    ...transport,
  });
  const replay = finish();
  signal?.throwIfAborted();
  return {
    features,
    sources,
    metrics: {
      ...replay,
      languageServerStarts: 0,
      semanticRpcRequests: 0,
      workspaceRestores: 0,
      sourceFiles: sources.size,
      sourceBytes: total,
      sourceLoadMs,
      totalMs: performance.now() - started,
    },
    provenance: {
      schema: "OfflineReaderNormalization/1",
      raw: reference,
      rawIdentity: identity,
      workspaceSymbolStrategy: workspaceSymbols.strategy,
      legacyWorkspacePlanRecovered: workspaceSymbols.recovered,
      request: keyOf(configuration, normalization),
      sourceInventory: keyOf(raw.bindings.map(({ name, hash, bytes }) => ({ name, hash, bytes }))),
      boundary:
        "Complete offline reader normalization only; does not certify base position queries, a production provider root or publication.",
    },
  };
}
