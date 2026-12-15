/** Publication gate. Coverage describes scope, never permission to hide errors. */
import { keyOf, canonical, digest } from "../storage/content-identity.mjs";
import { ContentStore } from "../storage/storage-access.mjs";
import { withDiagnosticContext } from "../execution/diagnostics.mjs";
import {
  retainedPythonSourceWitnesses,
  retainedPythonRawDiagnostic,
  retainedPythonDisplayDiagnostic,
} from "./python/python-source-diagnostic-policy.mjs";
// Evidence validation only decodes existing bytes. It must not pull the
// presentation producer into native-provider collection dependencies.
import { NavigationCodecGraph as NavigationGraph } from "../navigation/records/navigation-codec.mjs";
import {
  independentContextValidation,
  assertIndependentChild,
} from "../navigation/navigation-context-contract.mjs";

import { SEMANTIC_VALIDATION_VERSION } from "./semantic-validation-record.mjs";
export { SEMANTIC_VALIDATION_VERSION, semanticValidation } from "./semantic-validation-record.mjs";

/** Reader graph is packed separately. Do not serialize raw envelopes or
 * cache/run counters into immutable publication evidence. */
function readerEvidence(reader) {
  const state = (feature = {}, action) => ({
    status: feature.status,
    reason: feature.reason,
    error: feature.error,
    complete: feature.complete,
    truncated: feature.truncated,
    ...(action === "diagnostics" ? { items: feature.items } : {}),
    ...(["callHierarchy", "typeHierarchy", "documentHighlights"].includes(action)
      ? {
          queries: (feature.items ?? feature.queries ?? []).map(({ offset, status, reason, error }) => ({
            offset,
            status,
            reason,
            error,
          })),
        }
      : {}),
  });
  return {
    abi: reader.abi,
    context: reader.context,
    toolDigest: reader.toolDigest,
    sources: reader.sources ?? keyOf(reader.sourceIdentities ?? {}),
    files: Object.fromEntries(
      Object.entries(reader.files ?? {}).map(([name, file]) => [
        name,
        {
          sourceHash: file.sourceHash,
          context: file.context,
          ...Object.fromEntries(
            Object.entries(file)
              .filter(([key]) => !["sourceHash", "context"].includes(key))
              .map(([key, value]) => [key, state(value, key)]),
          ),
        },
      ]),
    ),
    hierarchy: Object.fromEntries(
      Object.entries(reader.hierarchy ?? {}).map(([id, node]) => [
        id,
        {
          incoming: state(node.incoming),
          outgoing: state(node.outgoing),
        },
      ]),
    ),
    workspaceSymbols: state(reader.workspaceSymbols),
  };
}

/**
 * Validation evidence proves that every requested compiler query completed and
 * retained a clean diagnostic result. The semantic graph itself is validated
 * and content-addressed separately; copying it into this report can exceed
 * V8's maximum string length for large C++ closures.
 */
export function validationEvidenceOutput(output) {
  const sourceDiagnosticWitnesses = retainedPythonSourceWitnesses(output);
  const {
    files,
    symbols,
    occurrences,
    closure,
    hovers,
    reportedDiagnostics,
    omitted,
    readerFeatures,
    ...evidence
  } = output;
  const ordered = (items) =>
    items
      .map((value) => [canonical(value), value])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, value]) => value);
  let scope;
  if (closure) {
    // Actual requests and discovery routes belong to the run receipt, not
    // immutable semantic evidence: a cache hit must not change the graph ID.
    const { totals, boundaries: _boundaries, ...policy } = closure;
    const { requests: _requests, ...semanticTotals } = totals ?? {};
    scope = { ...policy, totals: semanticTotals };
  }
  return {
    ...evidence,
    ...(sourceDiagnosticWitnesses.length ? { sourceDiagnosticWitnesses } : {}),
    ...(readerFeatures ? { readerFeatures: readerEvidence(readerFeatures) } : {}),
    ...(scope ? { closure: scope } : {}),
    ...(hovers ? { hovers: ordered(hovers) } : {}),
    ...(reportedDiagnostics ? { reportedDiagnostics: ordered(reportedDiagnostics) } : {}),
    // External boundaries are retained in closure receipts. Query errors are
    // still preserved and rejected, both before and after this projection.
    ...(omitted ? { omitted: { query: omitted.query ?? 0 } } : {}),
    validationProjection: {
      files: Object.keys(files ?? {}).length,
      symbols: symbols?.length ?? 0,
      occurrences: occurrences?.length ?? 0,
    },
  };
}

export function semanticFailures(output) {
  const sourceWitnesses = retainedPythonSourceWitnesses(output);
  const errors = [];
  const add = (code, message, file, raw) => errors.push({ code, message, file, raw });
  if (!Array.isArray(output.diagnostics)) add("VALIDATION_MISSING", "provider omitted diagnostics result");
  for (const item of output.diagnostics ?? [])
    add(
      "QUERY_ERROR",
      typeof item === "string" ? item : (item.message ?? JSON.stringify(item)),
      item.file,
      item,
    );
  if (!Array.isArray(output.compiled) || !output.compiled.length)
    add("VALIDATION_MISSING", "provider omitted compiled-file verification");
  for (const item of output.invalid ?? []) {
    // The frozen Jedi adapter emits this guide only after checking a configured
    // sourceErrors target hash and proving the imported name is absent. Keep
    // the invalid reference and its explanation: it is a source defect, not a
    // provider execution failure or a fabricated definition. Other invalids,
    // diagnostics and failed queries remain hard failures.
    const explainedMissingImport =
      /^jedi\/[^/]+\/1$/u.test(output.backend ?? "") &&
      item.guideKey === "missing-historical-import" &&
      output.capabilities?.python?.references === "dynamic" &&
      output.capabilities?.python?.explain === "complete";
    if (!explainedMissingImport) add("COMPILE_ERROR", item.reason, item.file, item);
  }
  for (const item of output.hovers ?? [])
    if (item.status === "failed")
      add("QUERY_ERROR", item.error ?? item.reason ?? "hover failed", item.file, item);
  for (const item of output.dynamic ?? [])
    if (/query failed:/u.test(item.reason ?? "")) add("QUERY_ERROR", item.reason, item.file, item);
  if (output.readerFeatures) {
    const reader = output.readerFeatures;
    const states = new Set(["result", "queried-empty", "not-covered", "failed", "unsupported"]);
    const validHash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
    if (!reader.abi || !validHash(reader.context) || !validHash(reader.toolDigest))
      add("VALIDATION_MISSING", "reader frozen identity is missing");
    const check = (feature, file, action) => {
      if (!feature || !states.has(feature.status))
        add("VALIDATION_MISSING", `reader omitted query state: ${action}`, file);
      else if (feature.status === "failed")
        add("QUERY_ERROR", feature.error ?? feature.reason ?? `reader query failed: ${action}`, file);
    };
    check(reader.workspaceSymbols, "workspace", "symbolSearch");
    for (const [name, file] of Object.entries(reader.files ?? {})) {
      if (!validHash(file.sourceHash) || file.context !== reader.context)
        add("VALIDATION_MISSING", "reader file frozen identity mismatch", name);
      for (const [action, feature] of Object.entries(file)) {
        if (["sourceHash", "context"].includes(action)) continue;
        check(feature, name, action);
        if (["callHierarchy", "typeHierarchy", "documentHighlights"].includes(action))
          for (const query of feature?.items ?? feature?.queries ?? []) check(query, name, action);
        if (action === "diagnostics")
          for (const item of feature?.items ?? [])
            if (item.severity === "error" && !retainedPythonDisplayDiagnostic(sourceWitnesses, name, item))
              add(String(item.code ?? "COMPILE_ERROR"), item.message, name, item);
      }
    }
    for (const [id, node] of Object.entries(reader.hierarchy ?? {}))
      for (const direction of ["incoming", "outgoing"]) check(node[direction], id, direction);
  }
  for (const report of output.reportedDiagnostics ?? []) {
    for (const item of report.diagnostics ?? [])
      if (item.severity === 1 && !retainedPythonRawDiagnostic(sourceWitnesses, report.uri, item))
        add(String(item.code ?? "COMPILE_ERROR"), item.message, report.uri, item);
  }
  if (/-lsp\//u.test(output.backend ?? "")) {
    for (const file of output.compiled ?? []) {
      if (
        !(output.reportedDiagnostics ?? []).some(
          (report) =>
            typeof report.uri === "string" &&
            decodeURI(report.uri).endsWith("/" + file) &&
            Array.isArray(report.diagnostics),
        )
      )
        add("VALIDATION_MISSING", "language server omitted diagnostics for compiled file", file);
    }
  }
  if (output.backend === "clangd") {
    const names = new Set([
      ...(output.compiled ?? []),
      ...(output.closure?.files ?? []),
      ...Object.keys(output.compilation ?? {}),
    ]);
    for (const file of names) {
      const check = output.compilation?.[file];
      if (!check || check.status !== "parsed" || !Array.isArray(check.diagnostics))
        add(
          "VALIDATION_MISSING",
          "clangd requires a clean, retained diagnostic result for each queried file",
          file,
          check,
        );
      for (const item of check?.errors ?? [])
        add(String(item.code ?? "COMPILE_ERROR"), item.message, file, item);
    }
    if (output.omitted?.query) add("QUERY_ERROR", `${output.omitted.query} clangd requests failed`);
  }
  return errors;
}

export async function validateSemanticOutput(cache, output, { snapshot, request, buildContext = "default" }) {
  const store = new ContentStore(cache);
  const failures = semanticFailures(output);
  // Preserve every validation-relevant response, including warnings, empty
  // responses and original diagnostics, even when no receipt can be issued.
  // The independently verified semantic graph stays in its chunked stores.
  const report = {
    version: SEMANTIC_VALIDATION_VERSION,
    snapshot,
    request,
    buildContext,
    output: validationEvidenceOutput(output),
    failures,
  };
  const reportDigest = await store.put(canonical(report));
  if (failures.length) {
    throw new AggregateError(
      failures.map((failure) =>
        withDiagnosticContext(new Error(failure.message), {
          stage: "verify",
          backend: output.backend,
          buildContext,
          code: failure.code,
          file: failure.file,
          line: failure.raw?.range?.start ? failure.raw.range.start.line + 1 : undefined,
          column: failure.raw?.range?.start ? failure.raw.range.start.character + 1 : undefined,
          rootCause: failure.message,
          hint: `修复后重新采集；完整原始报告：${store.file(reportDigest)}`,
        }),
      ),
      `semantic validation failed; full report: ${store.file(reportDigest)}`,
    );
  }
  return { backend: output.backend, buildContext, report: reportDigest };
}

export function assertSemanticValidation(index) {
  const proof = index.validation;
  if (
    proof?.version !== SEMANTIC_VALIDATION_VERSION ||
    proof.status !== "passed" ||
    proof.snapshot !== index.snapshot ||
    proof.request !== index.request ||
    !Array.isArray(proof.evidence)
  )
    throw Error("prebuilt semantic validation is missing or stale; recollect diagnostics before publishing");
  if (!proof.evidence.length && Object.values(index.coverage).some((scope) => scope.status !== "source-only"))
    throw Error("semantic coverage has no verified provider evidence");
  for (const item of proof.evidence)
    if (!item.backend || !item.buildContext || !/^[a-f0-9]{64}$/u.test(item.report ?? ""))
      throw Error("invalid semantic validation evidence");
  independentContextValidation(index);
  return proof;
}

export async function verifySemanticEvidence(cache, index) {
  const store = new ContentStore(cache);
  return verifySemanticEvidenceWithReader(index, (hash) => store.get(hash));
}

/** Same semantic gate for resident CAS and explicitly authenticated archives. */
export async function verifySemanticEvidenceWithReader(index, read) {
  const proof = assertSemanticValidation(index);
  if (independentContextValidation(index)) {
    const graph = new NavigationGraph(".");
    graph.store.get = read;
    const expected = [];
    for (const [name, ref] of Object.entries(index.variants)) {
      const child = assertIndependentChild(index, name, await graph.read(ref));
      await verifySemanticEvidenceWithReader(child, read);
      expected.push(
        ...child.validation.evidence.map((item) => ({ ...item, variant: name, request: child.request })),
      );
    }
    const sort = (values) => values.map((value) => canonical(value)).sort();
    if (canonical(sort(expected)) !== canonical(sort(proof.evidence)))
      throw Error("independent wrapper evidence differs from its exact child proofs");
    return keyOf(proof);
  }
  for (const evidence of proof.evidence) {
    const bytes = await read(evidence.report);
    const failure = (code, message, hint) =>
      withDiagnosticContext(new Error(message), {
        stage: "verify",
        code,
        project: index.project,
        request: index.request,
        snapshot: index.snapshot,
        backend: evidence.backend,
        buildContext: evidence.buildContext,
        report: evidence.report,
        hint,
      });
    if (!bytes || digest(bytes) !== evidence.report)
      throw failure(
        "SEMANTIC_EVIDENCE_MISSING",
        "missing/corrupt semantic validation report: " + evidence.report,
        "Restore the exact authenticated report from a semantic evidence archive; otherwise recover validated raw checkpoints or recollect this context. Navigation bytes alone are not validation evidence.",
      );
    let report;
    try {
      report = JSON.parse(bytes);
    } catch {
      throw failure(
        "SEMANTIC_EVIDENCE_INVALID",
        "invalid semantic validation report: " + evidence.report,
        "The retained report is not valid JSON; do not replace it with an empty result.",
      );
    }
    if (
      report.version !== SEMANTIC_VALIDATION_VERSION ||
      report.snapshot !== index.snapshot ||
      report.request !== index.request ||
      report.buildContext !== evidence.buildContext ||
      report.output?.backend !== evidence.backend ||
      report.failures?.length !== 0 ||
      semanticFailures(report.output).length
    )
      throw failure(
        "SEMANTIC_EVIDENCE_REJECTED",
        "failed or stale semantic validation report cannot authorize a prebuilt index: " + evidence.report,
        "Inspect this exact backend and compilation context; missing coverage and service errors must remain distinct.",
      );
  }
  return keyOf(proof);
}
