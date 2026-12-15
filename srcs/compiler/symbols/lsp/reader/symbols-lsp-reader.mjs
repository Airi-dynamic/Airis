/** Read-only, language-neutral LSP 3.17 reader capture. Protocol answers, not
 * text search, supply every semantic item. No edits, commands or online server
 * are delivered. Callers own frozen tool/project setup and source admission.
 * Protocol source: https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/
 */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { digest, keyOf } from "../../../storage/content-identity.mjs";
import { hash } from "../../symbols-contract.mjs";
import { FrozenLspSources } from "../symbols-lsp-sources.mjs";
import { createLspReaderEvidence } from "./symbols-lsp-reader-evidence.mjs";
import { requestLspReaderRecord } from "./symbols-lsp-reader-response.mjs";
import { assembleNativeReaderSelection } from "../../reader/symbols-reader-selection.mjs";
import {
  joinRetainedRawPages,
  joinDeferredRaw,
  isDeferredRaw,
} from "../../../reader/proofs/reader-raw-pages.mjs";

export const LSP_READER_ABI = "lsp-static-reader-features/3";
const kinds = [
  null,
  "file",
  "module",
  "namespace",
  "package",
  "class",
  "method",
  "property",
  "field",
  "constructor",
  "enum",
  "interface",
  "function",
  "variable",
  "constant",
  "string",
  "number",
  "boolean",
  "array",
  "object",
  "key",
  "null",
  "enumMember",
  "struct",
  "event",
  "operator",
  "typeParameter",
];
const result = (items, extra = {}) => ({
  status: items.length ? "result" : "queried-empty",
  items,
  ...extra,
});
const unsupported = (reason) => ({ status: "unsupported", reason, items: [] });
const contains = (outer, inner) => outer.start <= inner.start && inner.end <= outer.end;
const symbolKind = (kind) => {
  if (!Number.isSafeInteger(kind) || !kinds[kind]) throw Error("invalid LSP symbol kind");
  return kinds[kind];
};
const symbolTags = (item) => (item.deprecated || item.tags?.includes(1) ? ["deprecated"] : []);

/** Bounded failure diagnostics only. Projection/handle counts are evidence,
 * never permission to merge compiler nodes or turn a failed capture empty. */
export function hierarchyQueueEvidence(queued, selected) {
  const scope = new Set(selected),
    families = new Map(),
    files = new Map(),
    projections = new Set(),
    nativeMembers = new Set();
  let inScope = 0,
    withNativeMember = 0;
  for (const { converted: item, raw } of queued.values()) {
    if (scope.has(item.file)) inScope++;
    families.set(item.family, (families.get(item.family) ?? 0) + 1);
    files.set(item.file, (files.get(item.file) ?? 0) + 1);
    projections.add(keyOf(item.family, item.file, item.kind, item.selection));
    if (
      raw.data?.kind === "docs-jdt-compiler-member/5" &&
      typeof raw.data.handle === "string" &&
      typeof raw.data.sourceSha256 === "string"
    ) {
      withNativeMember++;
      nativeMembers.add(keyOf(raw.data.kind, raw.data.handle, raw.data.sourceSha256));
    }
  }
  return {
    nodes: queued.size,
    selectedNodes: inScope,
    outsideSelectedNodes: queued.size - inScope,
    families: Object.fromEntries([...families].sort()),
    files: files.size,
    largestFiles: [...files]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 32)
      .map(([file, nodes]) => ({ file, nodes, selected: scope.has(file) })),
    distinctSelectionProjections: projections.size,
    withNativeMember,
    distinctNativeMembers: nativeMembers.size,
    boundary:
      "Counts diagnose actual queued frozen nodes; projection or opaque compiler handles do not define semantic deduplication or successful coverage.",
  };
}

export { lspReaderSource, readerSourceCoordinateStats } from "../symbols-lsp-source-coordinates.mjs";

/** Source-scoped advanced capture. A server error/cancellation/invalid answer
 * fails capture; only an actual null/empty answer is queried-empty. Features
 * not negotiated are unsupported. Frozen-but-unqueried and external targets
 * retain explicit boundary records rather than invented empty hierarchies. */
export async function collectLspReaderFeatures({
  session,
  sources,
  names,
  context,
  nativeEntryContext,
  entryCache,
  replayAllEntries = false,
  toolDigest,
  beforeSave,
  onRaw,
  onReaderEntry,
  signal,
  request,
  requestRecord,
  diagnostics,
  diagnosticBoundary,
  finishFile,
  sourceRegistry,
  prepareSources,
  resolveResponse,
  sourceBoundary,
  workspaceSymbolPlan,
  workspaceSymbolStrategy = "service-empty-query-catalog",
  highlightOffsets = {},
  hierarchyRangePolicy = "lsp-enclosing-range",
  hierarchyTraversalPolicy = "after-files/1",
  hierarchyMethodSupport = {},
  hierarchyMethodCoverage = {},
  hierarchyIdentityPolicy = "projection/1",
  hierarchyContinuationPolicy = "issuer-recursive/1",
  limits = {},
}) {
  hash(context);
  hash(toolDigest);
  if (
    onReaderEntry !== undefined &&
    (typeof onReaderEntry !== "function" ||
      hierarchyTraversalPolicy !== "within-main-file-lease/1" ||
      hierarchyContinuationPolicy !== "own-file-native-witness/1")
  )
    throw Error(
      "reader entry checkpoints require isolated main-file traversal and native continuation witnesses",
    );
  if (typeof beforeSave !== "function" || !session?.capabilities)
    throw Error("sealed initialized LSP reader session required");
  const caps = session.capabilities;
  if (
    ![
      "lsp-enclosing-range",
      "gopls-identifier-range/1",
      "pyright-identifier-range/1",
      "jdt-enclosing-range/1",
      "clangd17-index-identifier-range/1",
    ].includes(hierarchyRangePolicy)
  )
    throw Error("unknown LSP hierarchy range policy");
  if (!["after-files/1", "within-main-file-lease/1"].includes(hierarchyTraversalPolicy))
    throw Error("unknown LSP hierarchy traversal policy");
  if (
    !["projection/1", "clangd17-issued-origin-data/1"].includes(hierarchyIdentityPolicy) ||
    (hierarchyIdentityPolicy === "clangd17-issued-origin-data/1" &&
      hierarchyTraversalPolicy !== "within-main-file-lease/1")
  )
    throw Error("unverified LSP hierarchy identity policy");
  if (
    !["issuer-recursive/1", "own-file-native-witness/1"].includes(hierarchyContinuationPolicy) ||
    (hierarchyContinuationPolicy === "own-file-native-witness/1" &&
      (hierarchyIdentityPolicy !== "clangd17-issued-origin-data/1" ||
        hierarchyTraversalPolicy !== "within-main-file-lease/1"))
  )
    throw Error("unverified LSP hierarchy continuation policy");
  if (nativeEntryContext !== undefined) {
    hash(nativeEntryContext);
    if (
      hierarchyIdentityPolicy !== "clangd17-issued-origin-data/1" ||
      hierarchyTraversalPolicy !== "within-main-file-lease/1" ||
      hierarchyContinuationPolicy !== "own-file-native-witness/1"
    )
      throw Error("stable reader identities require isolated native entries");
  }
  const continuationMethods = new Set([
    "callHierarchy/incomingCalls",
    "callHierarchy/outgoingCalls",
    "typeHierarchy/supertypes",
    "typeHierarchy/subtypes",
  ]);
  if (
    !hierarchyMethodSupport ||
    Array.isArray(hierarchyMethodSupport) ||
    typeof hierarchyMethodSupport !== "object"
  )
    throw Error("invalid LSP hierarchy method support");
  for (const [method, value] of Object.entries(hierarchyMethodSupport)) {
    if (
      !continuationMethods.has(method) ||
      value?.status !== "unsupported" ||
      typeof value.reason !== "string" ||
      !value.reason ||
      !value.evidence
    )
      throw Error("unproven LSP hierarchy method support");
    hash(value.evidence);
  }
  if (
    !hierarchyMethodCoverage ||
    Array.isArray(hierarchyMethodCoverage) ||
    typeof hierarchyMethodCoverage !== "object"
  )
    throw Error("invalid LSP hierarchy method coverage");
  for (const [method, value] of Object.entries(hierarchyMethodCoverage)) {
    if (
      !continuationMethods.has(method) ||
      hierarchyMethodSupport[method] ||
      value?.complete !== false ||
      typeof value.coverage !== "string" ||
      !value.coverage ||
      typeof value.reason !== "string" ||
      !value.reason ||
      Object.keys(value).some((key) => !["complete", "coverage", "reason", "evidence"].includes(key))
    )
      throw Error("unproven LSP hierarchy method coverage");
    hash(value.evidence);
  }
  if (request && requestRecord) throw Error("ambiguous LSP reader request transport");
  if (caps.positionEncoding !== undefined && caps.positionEncoding !== "utf-16")
    throw Error("LSP reader requires negotiated UTF-16 encoding");
  const budget = { symbols: 20000, ...limits };
  if (Object.values(budget).some((value) => !Number.isSafeInteger(value) || value < 1))
    throw Error("invalid LSP reader budget");
  const byFile = new Map(),
    byName = new Map();
  for (const [absolute, source] of sources) {
    if (!path.isAbsolute(absolute) || byFile.has(path.resolve(absolute)) || byName.has(source.name))
      throw Error("ambiguous LSP reader source identity");
    hash(source.hash);
    if (digest(source.text) !== source.hash || Buffer.byteLength(source.text) !== source.bytes)
      throw Error("changed LSP reader source");
    byFile.set(path.resolve(absolute), source);
    byName.set(source.name, path.resolve(absolute));
  }
  const selected = [...new Set(names)].sort();
  if (!selected.length || selected.some((name) => !byName.has(name)))
    throw Error("LSP reader needs selected frozen sources");
  const registry = sourceRegistry ?? new FrozenLspSources(sources);
  if (!(registry instanceof FrozenLspSources) || registry.sources !== sources)
    throw Error("LSP reader protocol registry does not own its frozen source pool");
  for (const hook of [prepareSources, resolveResponse, sourceBoundary, workspaceSymbolPlan])
    if (hook !== undefined && typeof hook !== "function") throw Error("invalid LSP source adapter hook");
  if (
    entryCache &&
    (nativeEntryContext === undefined ||
      typeof entryCache.lookup !== "function" ||
      typeof entryCache.save !== "function" ||
      onRaw ||
      prepareSources ||
      resolveResponse ||
      sourceBoundary ||
      workspaceSymbolPlan ||
      workspaceSymbolStrategy !== "service-empty-query-catalog")
  )
    throw Error("normalized entry cache requires closed native entries without custom source/query hooks");
  const adapterDigest = digest(await readFile(new URL(import.meta.url)));
  const evidenceDigest = digest(
    await readFile(new URL("./symbols-lsp-reader-evidence.mjs", import.meta.url)),
  );
  const selectionDigest =
    nativeEntryContext === undefined
      ? null
      : digest(await readFile(new URL("../../reader/symbols-reader-selection.mjs", import.meta.url)));
  const projectionIdentity = keyOf(
    LSP_READER_ABI,
    adapterDigest,
    evidenceDigest,
    digest(await readFile(new URL("./symbols-lsp-reader-response.mjs", import.meta.url))),
    context,
    toolDigest,
    caps,
    selected,
    hierarchyRangePolicy,
    hierarchyTraversalPolicy,
    hierarchyMethodSupport,
    hierarchyMethodCoverage,
    hierarchyIdentityPolicy,
    hierarchyContinuationPolicy,
    workspaceSymbolStrategy,
    [...byFile.values()].map((source) => [source.name, source.hash]).sort(),
    // Protocol paths are provenance, not frozen file identity. Snapshot and
    // build context above already identify the input; temporary roots must
    // never change references, grouping, or stateless cache identity.
    highlightOffsets,
    budget,
    ...(selectionDigest ? [selectionDigest] : []),
  );
  // Native identity and projection recipe are distinct. Changing the file
  // selection, query positions, budgets or converter must not rename an
  // unchanged compiler entity. The caller's sealed entry context includes
  // the actual compiler/toolchain, database, capabilities and native contract;
  // toolDigest/adapterDigest still version the normalization cache/output.
  const identity =
    nativeEntryContext === undefined
      ? projectionIdentity
      : keyOf(
          "NativeReaderSemanticContext/1",
          LSP_READER_ABI,
          nativeEntryContext,
          caps,
          hierarchyRangePolicy,
          hierarchyTraversalPolicy,
          hierarchyMethodSupport,
          hierarchyMethodCoverage,
          hierarchyIdentityPolicy,
          hierarchyContinuationPolicy,
          workspaceSymbolStrategy,
          [...byFile.values()].map((source) => [source.name, source.hash]).sort(),
        );
  let queries = 0,
    responseBytes = 0,
    conversionRecord,
    receivedRecord;
  const responseEvidence = createLspReaderEvidence({
    ...(budget.queries === undefined ? {} : { uniqueLimit: Math.min(budget.queries, 2000000) }),
  });
  const raw = [],
    boundaries = [],
    files = {},
    hierarchy = {},
    pending = [],
    queued = new Map();
  const normalizedEntryWork = {
      executedUnits: 0,
      reusedUnits: 0,
      normalizedRequests: 0,
      retainedRequests: 0,
    },
    nativeEntryDiagnosticBoundaries = {},
    retainedEvidence = { units: 0, rpcResponses: 0, notifications: 0, recordBytes: 0 };
  let activeUnit,
    unitNodes,
    restoredHierarchyTargets = 0,
    normalizedProjectionWork;
  const rawPageGroups = [],
    completedUnits = [];
  const protocolIdentity = entryCache ? keyOf(registry.metadata()) : null;
  const unitRecipe = (kind, name) => ({
    identity,
    kind,
    name,
    protocolIdentity,
    normalization: keyOf(adapterDigest, evidenceDigest, selectionDigest, toolDigest),
    plan:
      kind === "workspace" ? { symbols: budget.symbols } : { highlightOffsets: highlightOffsets[name] ?? [] },
  });
  const evidenceSummary = () => {
    const executed = responseEvidence.summary();
    if (!retainedEvidence.units) return executed;
    return {
      kind: "lsp-reader-response-evidence/2-segmented",
      rpcResponses: executed.rpcResponses + retainedEvidence.rpcResponses,
      notifications: executed.notifications + retainedEvidence.notifications,
      recordBytes: executed.recordBytes + retainedEvidence.recordBytes,
      executed,
      retained: { ...retainedEvidence },
      boundary:
        "Executed response bodies measured normally; retained complete-unit counts are reused. Cross-unit duplicate-body statistics were not recomputed.",
    };
  };
  const checkUnitBudget = () => {
    if (budget.queries !== undefined && queries > budget.queries)
      throw Error("LSP reader query budget exhausted; no success result");
    if (budget.bytes !== undefined && responseBytes > budget.bytes)
      throw Error("LSP reader response budget exhausted; no success result");
    if (budget.hierarchy !== undefined && hierarchyWork > budget.hierarchy)
      throw Error("LSP reader hierarchy budget exhausted; no success result");
  };
  async function restoreUnit(kind, name) {
    if (!entryCache || replayAllEntries) return null;
    const unit = await entryCache.lookup(unitRecipe(kind, name));
    if (!unit) return null;
    if (kind === "file" && unit.file.sourceHash !== byFile.get(byName.get(name)).hash)
      throw Error("retained native file changed");
    queries += unit.metrics.queries;
    responseBytes += unit.metrics.responseBytes;
    hierarchyWork += unit.metrics.hierarchyExpansions;
    checkUnitBudget();
    if (!isDeferredRaw(unit.raw)) for (const row of unit.raw) raw.push(row);
    rawPageGroups.push(unit.raw);
    for (const boundary of unit.boundaries) boundaries.push(boundary);
    for (const [id, node] of Object.entries(unit.hierarchy)) {
      if (hierarchy[id] || queued.has(id)) throw Error("retained native unit overlaps another issuer");
      hierarchy[id] = node;
    }
    restoredHierarchyTargets += unit.metrics.hierarchyTargets;
    if (kind === "file") nativeEntryDiagnosticBoundaries[name] = unit.diagnosticBoundary;
    retainedEvidence.units++;
    retainedEvidence.rpcResponses += unit.metrics.queries;
    retainedEvidence.notifications += unit.metrics.notifications;
    retainedEvidence.recordBytes += unit.metrics.responseBytes;
    normalizedEntryWork.reusedUnits++;
    normalizedEntryWork.retainedRequests += unit.metrics.queries;
    completedUnits.push(unit);
    return unit;
  }
  function beginUnit(kind, name) {
    if (!entryCache) return;
    activeUnit = {
      recipe: unitRecipe(kind, name),
      raw: raw.length,
      boundaries: boundaries.length,
      queries,
      responseBytes,
      hierarchyWork,
    };
    unitNodes = [];
  }
  async function saveUnit(value) {
    if (!entryCache) return;
    const start = activeUnit,
      records = raw.slice(start.raw),
      requests = queries - start.queries;
    const unit = {
      schema: "NativeReaderNormalizationUnit/1",
      ...start.recipe,
      ...value,
      hierarchy: Object.fromEntries(unitNodes.map((id) => [id, hierarchy[id]])),
      boundaries: boundaries.slice(start.boundaries),
      raw: records,
      metrics: {
        queries: requests,
        notifications: records.length - requests,
        responseBytes: responseBytes - start.responseBytes,
        hierarchyExpansions: hierarchyWork - start.hierarchyWork,
        hierarchyTargets: unitNodes.length,
      },
    };
    if (start.recipe.kind === "file")
      unit.diagnosticBoundary = nativeEntryDiagnosticBoundaries[start.recipe.name] ?? null;
    await beforeSave({ full: true });
    check();
    const saved = await entryCache.save(start.recipe, unit);
    rawPageGroups.push(saved?.raw ?? records);
    if (saved?.unit) completedUnits.push(saved.unit);
    normalizedEntryWork.executedUnits++;
    normalizedEntryWork.normalizedRequests += requests;
    activeUnit = null;
    unitNodes = null;
  }
  const check = () => {
    if (signal?.aborted) throw signal.reason ?? Error("LSP reader cancelled");
  };
  const capable = (name) => {
    const value = caps[name];
    if (value !== undefined && typeof value !== "boolean" && (typeof value !== "object" || value === null))
      throw Error(`invalid LSP reader capability ${name}`);
    return !!value;
  };
  const capture = async (record) => {
    // A received answer remains evidence even if storage capacity is exhausted.
    // Duplicate measurement never memoizes or suppresses semantic queries.
    receivedRecord = record;
    responseBytes += responseEvidence.observe(record).recordBytes;
    if (budget.bytes !== undefined && responseBytes > budget.bytes)
      throw Error("LSP reader response budget exhausted; no success result");
    raw.push(record);
    await onRaw?.(record);
    check();
    await beforeSave();
  };
  const query = async (method, params) => {
    let received;
    try {
      check();
      queries++;
      if (budget.queries !== undefined && queries > budget.queries)
        throw Error("LSP reader query budget exhausted; no success result");
      const record = requestRecord
        ? await requestRecord(method, params, { signal })
        : !request && typeof session.requestCaptured === "function"
          ? await requestLspReaderRecord(session, method, params)
          : null;
      if (
        requestRecord &&
        (!record || typeof record.reused !== "boolean" || !Object.hasOwn(record, "response"))
      )
        throw Error("invalid LSP reader request evidence");
      const response = record
        ? record.response
        : await (request ? request(method, params, { signal }) : session.request(method, params, 60000));
      if (response === undefined) throw Error(`LSP omitted response: ${method}`);
      const captured = {
        method,
        params,
        response,
        reused: record?.reused === true,
        ...(record?.capture ? { capture: record.capture } : {}),
        ...(record?.reused ? { originalResponse: record.originalResponse, origins: record.origins } : {}),
      };
      received = captured;
      await capture(captured);
      try {
        await resolveResponse?.({ method, params, response, query, registry });
      } finally {
        // Attachment hydration can issue nested protocol requests. Conversion
        // still concerns this parent's actual answer, not the last source text.
        conversionRecord = captured;
      }
      return response;
    } catch (error) {
      // Evidence of failure is not a semantic answer. Preserve source/context
      // and the actual RPC envelope, never replace it with an empty result.
      const failure = new Error(error.message, { cause: error });
      if (error.lspFailure) failure.lspFailure = error.lspFailure;
      failure.readerFailure = {
        abi: LSP_READER_ABI,
        context: identity,
        toolDigest,
        selected,
        sourceIdentities: Object.fromEntries(
          [...byFile.values()].map((source) => [source.name, { hash: source.hash, bytes: source.bytes }]),
        ),
        method,
        params,
        stage: received ? "response-capture-or-source-resolution" : "request",
        error: error.message,
        ...(received ? { responseRecord: received } : {}),
        ...(error.readerFailure ? { nestedFailure: error.readerFailure } : {}),
        ...(error.lspFailure ? { transport: error.lspFailure } : {}),
        ...(error.readerRawCapture ? { rawCapture: error.readerRawCapture } : {}),
        completedRequests: evidenceSummary().rpcResponses,
        limits: budget,
        responseBytes,
        responseEvidence: evidenceSummary(),
        hierarchyQueue: hierarchyQueueEvidence(queued, selected),
        hierarchyExpansions: hierarchyWork,
      };
      throw failure;
    }
  };
  const array = (value, what) => {
    if (value === null) return [];
    if (!Array.isArray(value)) throw Error(`invalid LSP ${what} response`);
    return value;
  };
  const locate = (uri, range, from, action) => {
    if (typeof uri !== "string") throw Error(`invalid LSP ${action} URI`);
    const source = registry.lookup(uri);
    if (!source) {
      boundaries.push({ from, action, uri, reason: "unfrozen-source" });
      return null;
    }
    return { file: source.name, ...source.range(range) };
  };
  const outlineItem = (item, uri, from) => {
    if (typeof item.name !== "string" || !item.name) throw Error("invalid LSP outline name");
    const target = locate(item.location?.uri ?? uri, item.location?.range ?? item.range, from, "outline");
    if (!target) return null;
    const source = byFile.get(byName.get(target.file));
    const selection = item.selectionRange
      ? source.range(item.selectionRange)
      : { start: target.start, end: target.end };
    if (!contains(target, selection)) throw Error("LSP outline selection outside owning range");
    if (item.children !== undefined && !Array.isArray(item.children))
      throw Error("invalid LSP outline children");
    const children = (item.children ?? []).map((child) => outlineItem(child, uri, from)).filter(Boolean);
    if (children.some((child) => child.file !== target.file || !contains(target, child.range)))
      throw Error("LSP outline child outside owning source range");
    const kind = symbolKind(item.kind);
    return {
      id: keyOf(LSP_READER_ABI, identity, target.file, item.name, kind, target, selection),
      file: target.file,
      name: item.name,
      kind,
      range: { start: target.start, end: target.end },
      selection,
      detail: item.detail ?? item.containerName ?? "",
      tags: symbolTags(item),
      children,
    };
  };
  let hierarchyWork = 0,
    hierarchyAt = 0,
    hierarchyOrigin;
  const node = (item, family, from) => {
    if (!item || typeof item.name !== "string") throw Error("invalid LSP hierarchy item");
    const target = locate(item.uri, item.range, from, family);
    if (!target) return null;
    const selection = byFile.get(byName.get(target.file)).range(item.selectionRange);
    if (!contains(target, selection)) {
      const failure = Error("LSP hierarchy selection outside source range");
      failure.readerConversion = {
        family,
        from,
        item,
        file: target.file,
        sourceHash: byFile.get(byName.get(target.file)).hash,
        target,
        selection,
      };
      throw failure;
    }
    // A macro can project distinct compiler functions onto exactly the same
    // file/name/range. Use the service's stable compiler witness, not its
    // session/token continuation, to preserve both nodes across process restarts.
    let semanticIdentity;
    if (item.data?.kind === "docs-rust-compiler-function/1") {
      if (
        family !== "callHierarchy" ||
        typeof item.data.semanticIdentity !== "string" ||
        !/^[a-f0-9]{40}$/u.test(item.data.semanticIdentity)
      )
        throw Error("invalid Rust compiler hierarchy semantic identity");
      semanticIdentity = item.data.semanticIdentity;
    }
    const nativeID =
      hierarchyIdentityPolicy === "clangd17-issued-origin-data/1"
        ? family === "callHierarchy"
          ? item.data
          : item.data?.symbolID
        : null;
    const nativeWitness =
      typeof nativeID === "string" && /^[A-F0-9]{16}$/u.test(nativeID)
        ? { kind: "clangd17-issued-origin-data/1", symbolID: nativeID, dataDigest: keyOf(item.data) }
        : null;
    const kind = symbolKind(item.kind),
      id = nativeWitness
        ? keyOf(LSP_READER_ABI, identity, family, hierarchyOrigin, target.file, selection, nativeWitness)
        : keyOf(
            LSP_READER_ABI,
            identity,
            family,
            target.file,
            item.name,
            kind,
            target,
            selection,
            ...(semanticIdentity ? [semanticIdentity] : []),
            ...(hierarchyTraversalPolicy === "within-main-file-lease/1" ? [hierarchyOrigin] : []),
          );
    if (!queued.has(id)) {
      const converted = {
        id,
        file: target.file,
        name: item.name,
        kind,
        family,
        range: { start: target.start, end: target.end },
        selection,
        detail: item.detail ?? "",
        tags: symbolTags(item),
        ...(hierarchyTraversalPolicy === "within-main-file-lease/1" ? { queryOrigin: hierarchyOrigin } : {}),
        ...(nativeWitness ? { semanticWitness: nativeWitness } : {}),
      };
      queued.set(id, { converted, raw: item });
      pending.push(id);
      unitNodes?.push(id);
    }
    return id;
  };
  const convertedDiagnostic = (item, uri, from) => {
    if (
      typeof item.message !== "string" ||
      (item.severity !== undefined && ![1, 2, 3, 4].includes(item.severity))
    )
      throw Error("invalid LSP diagnostic");
    const target = locate(uri, item.range, from, "diagnostics");
    if (!target) return null;
    const related = [];
    for (const info of item.relatedInformation ?? []) {
      if (typeof info.message !== "string") throw Error("invalid LSP related diagnostic");
      const location = locate(info.location?.uri, info.location?.range, from, "diagnostics");
      related.push({ message: info.message, ...(location ? { location } : {}) });
    }
    return {
      ...target,
      message: item.message,
      severity: [null, "error", "warning", "information", "suggestion"][item.severity ?? 3],
      ...(item.code !== undefined ? { code: item.code } : {}),
      source: item.source ?? "lsp",
      tags: (item.tags ?? []).map((tag) =>
        tag === 1
          ? "unnecessary"
          : tag === 2
            ? "deprecated"
            : (() => {
                throw Error("invalid LSP diagnostic tag");
              })(),
      ),
      related,
      ...(item.codeDescription ? { codeDescription: item.codeDescription } : {}),
    };
  };
  try {
    await beforeSave({ full: true });
    check();
    let prefetchedSymbols;
    let workspaceSymbols = unsupported("workspace-symbol-provider-not-negotiated");
    const savedWorkspace = await restoreUnit("workspace", selected[0]);
    if (savedWorkspace) workspaceSymbols = savedWorkspace.workspaceSymbols;
    else {
      beginUnit("workspace", selected[0]);
      await onReaderEntry?.({ phase: "begin", kind: "workspace", name: selected[0] });
      await prepareSources?.({ query, registry, selected });
      if (capable("workspaceSymbolProvider")) {
        const plan = workspaceSymbolPlan
          ? await workspaceSymbolPlan({ query, registry, selected, capabilities: caps })
          : {
              queries: [""],
              scope: "service-empty-query-catalog",
              reason:
                "LSP workspace/symbol empty-query responses are service-defined; not an exhaustive project enumeration",
            };
        if (
          !plan ||
          !Array.isArray(plan.queries) ||
          new Set(plan.queries).size !== plan.queries.length ||
          plan.queries.length > 128 ||
          plan.queries.some((value) => typeof value !== "string" || value.length > 1024) ||
          plan.scope !== workspaceSymbolStrategy ||
          typeof plan.reason !== "string" ||
          !plan.reason.length ||
          (plan.documentSymbols !== undefined && !(plan.documentSymbols instanceof Map))
        )
          throw Error("invalid bounded native workspace-symbol query plan");
        if (
          (plan.serviceResultLimit !== undefined &&
            (!Number.isSafeInteger(plan.serviceResultLimit) || plan.serviceResultLimit < 1)) ||
          (plan.querySeedCount !== undefined &&
            (!Number.isSafeInteger(plan.querySeedCount) || plan.querySeedCount < plan.queries.length)) ||
          (plan.querySeedLimit !== undefined &&
            (!Number.isSafeInteger(plan.querySeedLimit) || plan.querySeedLimit < plan.queries.length)) ||
          (plan.querySeedsOmitted !== undefined &&
            (!Number.isSafeInteger(plan.querySeedsOmitted) ||
              plan.querySeedsOmitted < 0 ||
              plan.querySeedCount - plan.queries.length !== plan.querySeedsOmitted))
        )
          throw Error("invalid native workspace-symbol coverage metadata");
        prefetchedSymbols = plan.documentSymbols;
        if (
          prefetchedSymbols &&
          (prefetchedSymbols.size !== selected.length ||
            selected.some((name) => !prefetchedSymbols.has(name)))
        )
          throw Error("workspace-symbol query plan lacks selected native outlines");
        const items = [],
          seen = new Set();
        let received = 0,
          truncated = Boolean(plan.querySeedsOmitted);
        const boundaryStart = boundaries.length;
        for (const term of plan.queries) {
          const values = array(await query("workspace/symbol", { query: term }), "workspace symbols");
          received += values.length;
          if (plan.serviceResultLimit !== undefined && values.length >= plan.serviceResultLimit)
            truncated = true;
          if (values.length > budget.symbols) truncated = true;
          for (let item of values.slice(0, budget.symbols)) {
            if (!item?.location || typeof item.name !== "string") throw Error("invalid LSP workspace symbol");
            if (!item.location.range && caps.workspaceSymbolProvider?.resolveProvider)
              item = await query("workspaceSymbol/resolve", item);
            if (!item?.location?.range) {
              boundaries.push({ action: "symbolSearch", reason: "workspace-symbol-range-unavailable" });
              continue;
            }
            const target = locate(item.location.uri, item.location.range, "workspace", "symbolSearch");
            if (target) {
              const converted = {
                ...target,
                name: item.name,
                kind: symbolKind(item.kind),
                detail: item.containerName ?? "",
                tags: symbolTags(item),
              };
              const id = keyOf(converted);
              if (!seen.has(id)) {
                seen.add(id);
                if (items.length < budget.symbols) items.push(converted);
                else truncated = true;
              }
            }
          }
        }
        workspaceSymbols = result(items, {
          complete: false,
          scope: plan.scope,
          source: "workspace/symbol",
          coverage: plan.scope,
          queries: plan.queries,
          received,
          truncated,
          omitted: boundaries.length - boundaryStart,
          ...(plan.serviceResultLimit !== undefined ? { serviceResultLimit: plan.serviceResultLimit } : {}),
          ...(plan.querySeedCount !== undefined
            ? {
                querySeedCount: plan.querySeedCount,
                querySeedLimit: plan.querySeedLimit,
                querySeedsOmitted: plan.querySeedsOmitted,
              }
            : {}),
          reason: plan.reason,
        });
        if (!plan.queries.length) {
          workspaceSymbols.status = "not-covered";
          workspaceSymbols.reason = "workspace-symbol-query-plan-empty";
        }
        if (received && !items.length) workspaceSymbols.status = "not-covered";
      }
      await onReaderEntry?.({ phase: "complete", kind: "workspace", name: selected[0], raw: raw.slice() });
      await saveUnit({ workspaceSymbols });
    }
    for (const name of selected) {
      check();
      const savedFile = await restoreUnit("file", name);
      if (savedFile) {
        files[name] = savedFile.file;
        await finishFile?.(name);
        continue;
      }
      beginUnit("file", name);
      const entryStart = raw.length;
      await onReaderEntry?.({ phase: "begin", kind: "file", name });
      if (hierarchyTraversalPolicy === "within-main-file-lease/1") hierarchyOrigin = name;
      const absolute = byName.get(name),
        source = byFile.get(absolute),
        uri = registry.uri(name),
        textDocument = { uri };
      const unavailable = await sourceBoundary?.(name);
      if (unavailable) {
        if (typeof unavailable.reason !== "string" || !unavailable.reason)
          throw Error("LSP source boundary needs an explicit reason");
        files[name] = {
          sourceHash: source.hash,
          context: identity,
          ...Object.fromEntries(
            [
              "outline",
              "diagnostics",
              "inlayHints",
              "documentHighlights",
              "callHierarchy",
              "typeHierarchy",
            ].map((feature) => [feature, { status: "not-covered", reason: unavailable.reason }]),
          ),
        };
        boundaries.push({ from: name, action: "reader", reason: unavailable.reason });
        await finishFile?.(name);
        await onReaderEntry?.({ phase: "complete", kind: "file", name, raw: raw.slice(entryStart) });
        await saveUnit({ file: files[name] });
        continue;
      }
      let outline = unsupported("document-symbol-provider-not-negotiated");
      if (capable("documentSymbolProvider")) {
        const original = array(
          prefetchedSymbols?.has(name)
            ? prefetchedSymbols.get(name)
            : await query("textDocument/documentSymbol", { textDocument }),
          "document symbols",
        );
        const items = original.map((item) => outlineItem(item, uri, name)).filter(Boolean);
        outline = result(items);
        if (original.length && !items.length) outline.status = "not-covered";
      }
      let diagnosticFeature = { status: "not-covered", reason: "fresh-push-diagnostics-not-captured" };
      const boundary = await diagnosticBoundary?.(name, uri);
      nativeEntryDiagnosticBoundaries[name] = boundary ?? null;
      if (
        boundary !== undefined &&
        boundary !== null &&
        boundary.reason !== "imported-library-not-diagnostic-document"
      )
        throw Error("invalid LSP reader diagnostic boundary");
      if (boundary) {
        diagnosticFeature = { status: "not-covered", reason: boundary.reason, defaultEnabled: false };
        boundaries.push({ from: name, action: "diagnostics", reason: boundary.reason });
      } else if (capable("diagnosticProvider")) {
        const value = await query("textDocument/diagnostic", { textDocument });
        if (value?.kind !== "full" || !Array.isArray(value.items))
          throw Error("LSP omitted full initial document diagnostics");
        diagnosticFeature = result(
          value.items.map((item) => convertedDiagnostic(item, uri, name)),
          { defaultEnabled: false, origin: "pull" },
        );
        for (const [relatedUri, report] of Object.entries(value.relatedDocuments ?? {})) {
          if (report.kind !== "full" || !Array.isArray(report.items))
            throw Error("LSP initial related diagnostic omitted full content");
          for (const item of report.items) locate(relatedUri, item.range, name, "relatedDiagnostics");
        }
      } else if (diagnostics) {
        const value = await diagnostics(uri, { signal });
        if (value?.version !== undefined && value.version !== 1)
          throw Error("LSP reader push diagnostics are stale for the immutable version-1 document");
        if (
          !value ||
          typeof value.uri !== "string" ||
          registry.lookup(value.uri)?.name !== name ||
          !Array.isArray(value.diagnostics)
        )
          throw Error("fresh LSP push diagnostic notification missing");
        const record = { method: "textDocument/publishDiagnostics", params: value };
        await capture(record);
        diagnosticFeature = result(
          value.diagnostics.map((item) => convertedDiagnostic(item, uri, name)),
          {
            defaultEnabled: false,
            origin: "push",
            ...(value.version !== undefined ? { version: value.version } : {}),
          },
        );
      }
      let inlayHints = unsupported("inlay-hint-provider-not-negotiated");
      if (capable("inlayHintProvider")) {
        const values = array(
          await query("textDocument/inlayHint", { textDocument, range: source.fullRange }),
          "inlay hints",
        );
        inlayHints = result(
          values.map((item) => {
            if (
              ![undefined, 1, 2].includes(item.kind) ||
              (typeof item.label !== "string" && !Array.isArray(item.label))
            )
              throw Error("invalid LSP inlay hint");
            const parts =
              typeof item.label === "string"
                ? null
                : item.label.map((part) => {
                    if (typeof part.value !== "string") throw Error("invalid LSP inlay label part");
                    const target =
                      part.location && locate(part.location.uri, part.location.range, name, "inlayHints");
                    return {
                      label: part.value,
                      ...(part.tooltip !== undefined ? { tooltip: part.tooltip } : {}),
                      ...(target ? { location: target } : {}),
                    };
                  });
            return {
              file: name,
              offset: source.offset(item.position),
              label: parts ? parts.map((part) => part.label).join("") : item.label,
              ...(item.kind ? { kind: item.kind === 2 ? "Parameter" : "Type" } : {}),
              paddingLeft: item.paddingLeft === true,
              paddingRight: item.paddingRight === true,
              ...(parts ? { parts } : {}),
              ...(item.tooltip !== undefined ? { tooltip: item.tooltip } : {}),
            };
          }),
          { defaultEnabled: false },
        );
      }
      const offsets = new Set([0, ...(highlightOffsets[name] ?? [])]);
      const walk = (items) => {
        for (const item of items) {
          offsets.add(item.selection.start);
          walk(item.children);
        }
      };
      walk(outline.items ?? []);
      const documentHighlights = capable("documentHighlightProvider")
        ? { status: "result", items: [], complete: false, coverage: "explicit-and-outline-selections" }
        : unsupported("document-highlight-provider-not-negotiated");
      if (documentHighlights.status === "result")
        for (const offset of offsets) {
          const values = array(
            await query("textDocument/documentHighlight", {
              textDocument,
              position: source.position(offset),
            }),
            "document highlights",
          );
          documentHighlights.items.push({
            offset,
            ...result(
              values.map((item) => {
                if (![undefined, 1, 2, 3].includes(item.kind)) throw Error("invalid LSP highlight kind");
                return {
                  file: name,
                  ...source.range(item.range),
                  kind: [null, "text", "read", "write"][item.kind ?? 1],
                };
              }),
            ),
          });
        }
      const prepared = {};
      for (const [family, capability, method] of [
        ["callHierarchy", "callHierarchyProvider", "textDocument/prepareCallHierarchy"],
        ["typeHierarchy", "typeHierarchyProvider", "textDocument/prepareTypeHierarchy"],
      ]) {
        if (!capable(capability)) {
          prepared[family] = unsupported(`${capability}-not-negotiated`);
          continue;
        }
        const items = [];
        for (const offset of offsets) {
          const values = array(
            await query(method, { textDocument, position: source.position(offset) }),
            family,
          );
          const ids = values.map((item) => node(item, family, name)).filter(Boolean);
          const answer = result(ids);
          if (values.length && !ids.length) answer.status = "not-covered";
          items.push({ offset, ...answer });
        }
        prepared[family] = {
          status: items.every((item) => item.status === "queried-empty") ? "queried-empty" : "result",
          items,
          coverage: "outline-selections-and-file-entry",
          complete: false,
        };
      }
      files[name] = {
        context: identity,
        sourceHash: source.hash,
        outline,
        diagnostics: diagnosticFeature,
        inlayHints,
        documentHighlights,
        ...prepared,
      };
      if (hierarchyTraversalPolicy === "within-main-file-lease/1") await drainHierarchy();
      await finishFile?.(name);
      await onReaderEntry?.({ phase: "complete", kind: "file", name, raw: raw.slice(entryStart) });
      await saveUnit({ file: files[name] });
    }
    await drainHierarchy();
    async function drainHierarchy() {
      for (let at = hierarchyAt; at < pending.length; at++) {
        hierarchyAt = at + 1;
        check();
        const id = pending[at],
          { converted, raw: item } = queued.get(id);
        const foreignOrigin =
          hierarchyContinuationPolicy === "own-file-native-witness/1" &&
          converted.file !== converted.queryOrigin;
        if (!selected.includes(converted.file) || foreignOrigin) {
          const reason =
            foreignOrigin && (nativeEntryContext !== undefined || selected.includes(converted.file))
              ? "native-target-awaits-own-file-capture"
              : "frozen-target-outside-selected-reader-scope";
          boundaries.push({
            action: converted.family,
            from: id,
            file: converted.file,
            reason,
          });
          hierarchy[id] = {
            ...converted,
            incoming: { status: "not-covered", reason },
            outgoing: { status: "not-covered", reason },
          };
          for (const direction of ["incoming", "outgoing"]) {
            const method =
              converted.family === "callHierarchy"
                ? `callHierarchy/${direction === "incoming" ? "incomingCalls" : "outgoingCalls"}`
                : `typeHierarchy/${direction === "incoming" ? "supertypes" : "subtypes"}`;
            const support = hierarchyMethodSupport[method];
            if (support)
              hierarchy[id][direction] = { ...unsupported(support.reason), evidence: support.evidence };
          }
          continue;
        }
        // Returning a target is not work to expand it. Charge only nodes whose
        // continuation is actually attempted in this capture's live AST lease.
        let charged = false;
        const record = { ...converted };
        for (const direction of ["incoming", "outgoing"]) {
          const family = converted.family,
            method =
              family === "callHierarchy"
                ? `callHierarchy/${direction === "incoming" ? "incomingCalls" : "outgoingCalls"}`
                : `typeHierarchy/${direction === "incoming" ? "supertypes" : "subtypes"}`;
          const support = hierarchyMethodSupport[method];
          if (support) {
            record[direction] = { ...unsupported(support.reason), evidence: support.evidence };
            continue;
          }
          if (!charged) {
            if (budget.hierarchy !== undefined && hierarchyWork >= budget.hierarchy)
              throw Error("LSP hierarchy budget exhausted; no success result");
            hierarchyWork++;
            charged = true;
          }
          const values = array(await query(method, { item }), family),
            edges = [],
            before = boundaries.length;
          for (const value of values) {
            const targetId = node(
              family === "typeHierarchy" ? value : direction === "incoming" ? value.from : value.to,
              family,
              id,
            );
            if (!targetId) continue;
            const from = [];
            let attributedElsewhere = 0;
            if (family === "callHierarchy") {
              if (!Array.isArray(value.fromRanges)) throw Error("invalid LSP call-site ranges");
              const owner = direction === "incoming" ? queued.get(targetId).converted : converted;
              const caller = owner.file;
              const source = byFile.get(byName.get(caller));
              for (const range of value.fromRanges) {
                const location = source.range(range);
                // gopls v0.17.1 and basedpyright v1.31.0 deliberately return
                // identifier ranges (and a zero range for Python module callers).
                // Call sites are in the same frozen source, outside that range.
                // Preserve BOTH original ranges rather than inventing an extent.
                // See golang/tools gopls/internal/golang/call_hierarchy.go.
                // See basedpyright v1.31.0 callHierarchyProvider.ts.
                // LLVM 17 XRefs.cpp symbolToHierarchyItem explicitly projects
                // indexed callers to their identifier range (FIXME issue 59).
                // Preserve original same-file call sites without inventing bodies.
                const nativeClangdProjection =
                  hierarchyRangePolicy === "clangd17-index-identifier-range/1" &&
                  typeof queued.get(targetId).raw.data === "string" &&
                  /^[a-fA-F0-9]{16}$/u.test(queued.get(targetId).raw.data);
                const projected =
                  (["gopls-identifier-range/1", "pyright-identifier-range/1"].includes(
                    hierarchyRangePolicy,
                  ) ||
                    nativeClangdProjection) &&
                  contains(owner.range, owner.selection) &&
                  owner.range.start === owner.selection.start &&
                  owner.range.end === owner.selection.end;
                // JDT LS 1.50.0 computes calls of a lambda or anonymous-class
                // method (binary owner `Outer$N`) over its enclosing member: it
                // reports sites before/after the nested body and the invocation
                // that encloses it (e.g. `registry.gauge(..., x -> x.size())`).
                // Those sites belong to another caller, so they are never
                // delivered here; each is an explicit boundary and the direction
                // becomes incomplete. Partial overlaps and ordinary owners fail.
                const outside = !contains(owner.range, location),
                  partial =
                    outside &&
                    !contains(location, owner.range) &&
                    location.start < owner.range.end &&
                    owner.range.start < location.end;
                if (
                  hierarchyRangePolicy === "jdt-enclosing-range/1" &&
                  outside &&
                  !partial &&
                  /\$\d+$/u.test(owner.detail)
                ) {
                  boundaries.push({
                    action: family,
                    direction,
                    from: id,
                    file: caller,
                    reason: "service-call-site-encloses-nested-caller",
                    owner: owner.range,
                    location,
                  });
                  attributedElsewhere++;
                  continue;
                }
                if (!contains(owner.range, location) && !projected) {
                  const failure = Error("LSP call site outside owning caller range");
                  failure.readerConversion = {
                    family,
                    direction,
                    from: id,
                    item: value,
                    file: caller,
                    sourceHash: source.hash,
                    owner: owner.range,
                    location,
                  };
                  throw failure;
                }
                from.push({ file: caller, ...location });
              }
            }
            // Every site belonged to an enclosing caller: no edge for this node.
            if (attributedElsewhere && !from.length) continue;
            edges.push({ item: targetId, from });
          }
          // A native index projection can have valid answers while its protocol
          // cannot expose every source-qualified call. Do not call an incomplete
          // native empty answer complete, and never suppress range validation.
          record[direction] = result(edges, {
            complete: boundaries.length === before,
            ...(hierarchyMethodCoverage[method] ?? {}),
          });
          if (values.length && !edges.length) record[direction].status = "not-covered";
        }
        hierarchy[id] = record;
      }
    }
    if (hierarchyContinuationPolicy === "own-file-native-witness/1") {
      if (nativeEntryContext !== undefined) {
        const selection = {
          hierarchy,
          boundaries,
          selected,
          sourceHash: (name) => byFile.get(byName.get(name))?.hash,
        };
        if (entryCache?.project)
          normalizedProjectionWork = await entryCache.project({
            ...selection,
            units: completedUnits,
            files,
            workspaceSymbols,
          });
        else assembleNativeReaderSelection(selection);
      } else {
        // No opaque data crosses live sessions. This is a static navigation link
        // to an independently collected own-file answer, not an assertion that
        // different AST origins produce identical hierarchy answers.
        const key = (item) =>
          item.semanticWitness
            ? keyOf(
                item.family,
                item.file,
                byFile.get(byName.get(item.file)).hash,
                item.kind,
                item.selection,
                item.semanticWitness.symbolID,
              )
            : null;
        const own = new Map();
        for (const item of Object.values(hierarchy))
          if (item.file === item.queryOrigin && item.semanticWitness) {
            const k = key(item),
              ids = own.get(k) ?? [];
            ids.push(item.id);
            own.set(k, ids);
          }
        for (const item of Object.values(hierarchy))
          if (item.file !== item.queryOrigin && selected.includes(item.file)) {
            const ids = own.get(key(item)) ?? [];
            if (ids.length === 1)
              item.continuation = { policy: hierarchyContinuationPolicy, id: ids[0], queryOrigin: item.file };
            else
              for (const direction of ["incoming", "outgoing"])
                if (item[direction].status === "not-covered")
                  item[direction].reason = ids.length
                    ? "ambiguous-own-file-native-witness"
                    : "own-file-native-witness-not-collected";
          }
      }
    }
    check();
    await beforeSave({ full: true });
    if (digest(await readFile(new URL(import.meta.url))) !== adapterDigest)
      throw Error("LSP reader adapter changed during collection");
    if (
      digest(await readFile(new URL("./symbols-lsp-reader-evidence.mjs", import.meta.url))) !== evidenceDigest
    )
      throw Error("LSP reader evidence adapter changed during collection");
    if (
      selectionDigest &&
      digest(await readFile(new URL("../../reader/symbols-reader-selection.mjs", import.meta.url))) !==
        selectionDigest
    )
      throw Error("LSP reader selection assembler changed during collection");
    const deferred = entryCache?.deferred && !replayAllEntries;
    if (entryCache && !replayAllEntries && !deferred) joinRetainedRawPages(raw, rawPageGroups);
    return {
      abi: LSP_READER_ABI,
      hierarchyRangePolicy,
      hierarchyTraversalPolicy,
      hierarchyMethodSupport,
      hierarchyMethodCoverage,
      hierarchyIdentityPolicy,
      hierarchyContinuationPolicy,
      adapterDigest,
      context: identity,
      ...(nativeEntryContext === undefined
        ? {}
        : {
            normalizationIdentity: projectionIdentity,
            captureScope: { schema: "NativeReaderSelection/1", files: selected },
          }),
      toolDigest,
      sourceIdentities: Object.fromEntries(
        [...byFile.values()]
          .map((source) => [source.name, { hash: source.hash, bytes: source.bytes }])
          .sort(),
      ),
      protocolSources: registry.metadata(),
      files,
      workspaceSymbols,
      hierarchy,
      boundaries,
      raw: deferred ? joinDeferredRaw(rawPageGroups) : raw,
      ...(entryCache ? { normalizedEntryWork, nativeEntryDiagnosticBoundaries } : {}),
      ...(normalizedProjectionWork ? { normalizedProjectionWork } : {}),
      counters: {
        queries,
        hierarchyExpansions: hierarchyWork,
        hierarchyTargets: queued.size + restoredHierarchyTargets,
        responseBytes,
        responseEvidence: evidenceSummary(),
      },
      boundary:
        "Actual sealed LSP reader answers; production provider integration, static delivery, document/browser/corpus and PRE acceptance remain required",
    };
  } catch (error) {
    if (error.readerFailure) throw error;
    const failure = new Error(error.message, { cause: error });
    if (error.lspFailure) failure.lspFailure = error.lspFailure;
    failure.readerFailure = {
      abi: LSP_READER_ABI,
      context: identity,
      toolDigest,
      selected,
      sourceIdentities: Object.fromEntries(
        [...byFile.values()].map((source) => [source.name, { hash: source.hash, bytes: source.bytes }]),
      ),
      stage: "response-conversion-or-finalization",
      error: error.message,
      ...(receivedRecord ? { lastRecord: receivedRecord } : {}),
      ...(conversionRecord ? { conversionRecord } : {}),
      ...(error.readerConversion ? { conversion: error.readerConversion } : {}),
      completedRequests: evidenceSummary().rpcResponses,
      limits: budget,
      responseBytes,
      responseEvidence: evidenceSummary(),
      hierarchyQueue: hierarchyQueueEvidence(queued, selected),
      hierarchyExpansions: hierarchyWork,
    };
    throw failure;
  }
}
