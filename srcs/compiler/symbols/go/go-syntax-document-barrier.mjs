/** Native gopls change-processing barrier, not a shorter idle heuristic.
 * The pinned native-12 source updates session views synchronously in
 * cache.Session.DidModifyFiles before server.didModifyFiles launches diagnosis.
 * A fresh versioned publishDiagnostics therefore follows view installation.
 * The existing lease still compares real views on both sides of didOpen.
 * Other service versions must retain their independently verified barrier. */
import { reviewedGoSourceBuild, SNAPSHOT_GO_VERSIONS } from "./go-source-build-identity.mjs";
import { languageServerUriKey } from "../lsp/symbols-lsp.mjs";
export const GO_DIAGNOSTIC_BARRIER_VERSION = "v0.17.1+docs.error-method.12";
export const GO_DIAGNOSTIC_BARRIER_SHA256 =
  "38161bd3273c93eecaca31a5cf8c5805c9bce3e75e6e28420fe4e8be8cd8419b";
// Rebuilt from the same production sources. Session/text-sync/diagnostic files
// are byte-identical; two navigation files differ only before gofmt.
const reviewedBarrierTools = new Set([
  GO_DIAGNOSTIC_BARRIER_VERSION + ":" + GO_DIAGNOSTIC_BARRIER_SHA256,
  GO_DIAGNOSTIC_BARRIER_VERSION + ":343bdaac806d0ea6eb7357d8a61e9d0136029afe54593ea1d89c606f7635d2c9",
  // Only dispatch/file and package lookup change in this native-12 derivation;
  // session text synchronization and diagnostic publication remain identical.
  "v0.17.1+docs.file-batch.13:cde5594c6186543c31ccc95b0396e07cd0ca9f0d30e3e6d0eec3a8674149721b",
]);
const reviewedBarrierVersions = new Set([...reviewedBarrierTools].map((pair) => pair.split(":")[0]));
export function supportsGoDiagnosticSyntaxBarrier(server) {
  return reviewedBarrierTools.has(server?.version + ":" + server?.sha256);
}
// The two Linux builds use the same v0.17.1 module and dependencies with
// different CGO/trimpath flags. Session, text sync and diagnostic sources match.
const upstreamAuthoredTools = new Set([
  "1733d898f62f62314c41846efad10210cd0a1a4376da35a3c15fad044fa90b60",
  "76b97d418519610c4d35ce3e4e77ae505db473ab5ab174eca18bf86585520b06",
]);
export function supportsGoAuthoredDiagnosticBarrier(server) {
  // Native-12 uses the same view-before-diagnostics ordering for late
  // authored opens as for imported files. Only the reviewed serve builds
  // can use their version-1 receipt in place of a per-file quiet period.
  return (
    ((server?.version === GO_DIAGNOSTIC_BARRIER_VERSION && supportsGoDiagnosticSyntaxBarrier(server)) ||
      (server?.version === "v0.17.1" && upstreamAuthoredTools.has(server.sha256)) ||
      // Snapshot-local caches preserve the diagnostic barrier and open-file state.
      (SNAPSHOT_GO_VERSIONS.includes(server?.version) && reviewedGoSourceBuild(server))) &&
    server.args?.length === 1 &&
    server.args[0] === "serve"
  );
}

export async function waitForVersionedGoDiagnostics(lsp, uri, documentVersion, timeoutMs) {
  const key = languageServerUriKey(uri),
    started = performance.now();
  while (performance.now() - started < timeoutMs) {
    const remaining = Math.max(1, Math.ceil(timeoutMs - (performance.now() - started)));
    const value = await lsp.waitDiagnostics(uri, documentVersion, remaining);
    if (
      !value ||
      languageServerUriKey(value.uri) !== key ||
      !Array.isArray(value.diagnostics) ||
      (value.version !== undefined &&
        (!Number.isSafeInteger(value.version) || value.version > documentVersion))
    )
      throw Error("Go diagnostic barrier did not receive fresh versioned document diagnostics");
    if (value.version === documentVersion)
      return {
        elapsedMs: performance.now() - started,
        uri: key,
        version: documentVersion,
        diagnostics: value.diagnostics,
      };
    // An unversioned clearance after didClose cannot acknowledge didOpen.
    await new Promise((resolve) => setTimeout(resolve, Math.min(20, remaining)));
  }
  throw Error("Go diagnostic barrier did not receive fresh versioned document diagnostics before timeout");
}

const sessionVersions = new WeakMap();
export function goDiagnosticSyntaxBarrier(lsp, document, version, timeoutMs = 120000) {
  if (
    !reviewedBarrierVersions.has(version) ||
    typeof lsp.waitDiagnostics !== "function" ||
    typeof lsp.notify !== "function" ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    typeof document?.text !== "string"
  )
    throw Error("Go diagnostic barrier requires the pinned native-12 service and frozen document");
  const uri = languageServerUriKey(document.uri);
  // Reopening with version 1 would allow a delayed notification from an old
  // lease to satisfy readiness after notify() clears the transport cache.
  // Session-local monotonic versions start above the legacy lease's version.
  const versions = sessionVersions.get(lsp) ?? new Map();
  sessionVersions.set(lsp, versions);
  const previous = versions.get(uri) ?? 1;
  if (!Number.isSafeInteger(previous) || previous >= Number.MAX_SAFE_INTEGER)
    throw Error("Go syntax document version exhausted");
  const documentVersion = previous + 1;
  versions.set(uri, documentVersion);
  let observed = null;
  return {
    documentVersion,
    notify(method, params) {
      if (method === "textDocument/didOpen") {
        const current = params?.textDocument;
        if (!current || languageServerUriKey(current.uri) !== uri || current.text !== document.text)
          throw Error("Go diagnostic barrier may only open its frozen document");
        return lsp.notify(method, { ...params, textDocument: { ...current, version: documentVersion } });
      }
      return lsp.notify(method, params);
    },
    async waitIdle() {
      observed = await waitForVersionedGoDiagnostics(lsp, document.uri, documentVersion, timeoutMs);
    },
    get observation() {
      return observed;
    },
  };
}
