/** Check opened authored Go files before spending position/hierarchy RPC budgets. */
export async function preflightGoDiagnostics({ files, waitDiagnostics, timeoutMs, checkHealth = () => {} }) {
  if (
    !Array.isArray(files) ||
    !files.length ||
    new Set(files.map((item) => item.file)).size !== files.length ||
    files.some((item) => typeof item.file !== "string" || typeof item.uri !== "string") ||
    typeof waitDiagnostics !== "function" ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0
  )
    throw Error("invalid bounded Go diagnostic preflight");
  const start = performance.now(),
    deadline = start + timeoutMs,
    statuses = [];
  for (const item of files) {
    checkHealth();
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw Error("Go diagnostic preflight exceeded its fixed total deadline");
    const value = await waitDiagnostics(item.uri, 1, remaining);
    checkHealth();
    if (!value || !Array.isArray(value.diagnostics))
      throw Error("Go diagnostic preflight has no genuine response");
    statuses.push({
      file: item.file,
      uri: item.uri,
      sourceHash: item.sourceHash,
      status: value.diagnostics.some((entry) => entry.severity === 1) ? "failed" : "parsed",
      diagnostics: value.diagnostics,
    });
  }
  return {
    format: "go-authored-diagnostic-preflight/1",
    elapsedMs: performance.now() - start,
    files: statuses,
    passed: statuses.every((item) => item.status === "parsed"),
    positionQueriesIssued: 0,
    additionalDiagnosticRpcRequests: 0,
  };
}
