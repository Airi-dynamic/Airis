/** Exceptions change the release decision, never semantic coverage or integrity. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { digest } from "../../storage/content-identity.mjs";
import { projectRequestKey, relativePath, validateRootAcceptances } from "../symbols-contract.mjs";
import { nativeLanguages } from "../providers/symbols-native.mjs";
import {
  validateQueryLimitation,
  matchesQueryLimitation,
} from "../../semantic/evidence/semantic-query-limitation.mjs";
import { expandProviderContexts } from "../providers/symbols-provider-contexts.mjs";
import { canonical, keyOf } from "../../storage/content-identity.mjs";
const categories = new Set([
  "external-dependency-unavailable",
  "language-service-unsupported",
  "language-service-limitation",
]);
const permitted = new Set([
  "missing-semantic-provider",
  "missing-navigation-capability",
  "missing-position-hover",
  "missing-reader-features",
]);
const features = new Set([
  "navigation",
  "hover",
  "reader",
  "definition",
  "declaration",
  "typeDefinition",
  "implementation",
  "references",
  "outline",
  "symbolSearch",
  "callHierarchy",
  "typeHierarchy",
  "documentHighlights",
  "inlayHints",
  "diagnostics",
]);
const sha = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

export function validateExceptionRawEvidence(proof) {
  const raw = proof.raw;
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    !sha(raw.tool?.sha256) ||
    typeof raw.tool?.version !== "string" ||
    !raw.tool.version.trim()
  )
    throw Error("semantic exception lacks authenticated service/tool identity");
  if (proof.category === "language-service-limitation") {
    validateQueryLimitation(proof);
  } else if (proof.category === "external-dependency-unavailable") {
    if (
      proof.status !== "blocked" ||
      raw.kind !== "dependency-resolution-failure/1" ||
      !Array.isArray(raw.argv) ||
      !raw.argv.length ||
      raw.argv.some((value) => typeof value !== "string") ||
      !Number.isInteger(raw.exitCode) ||
      raw.exitCode === 0 ||
      typeof raw.stderr !== "string" ||
      !raw.stderr.trim() ||
      !["not-found", "permission-denied", "network-unavailable"].includes(raw.reason) ||
      typeof raw.dependency?.name !== "string" ||
      !raw.dependency.name.trim() ||
      typeof raw.dependency?.version !== "string" ||
      !raw.dependency.version.trim() ||
      typeof raw.dependency?.checksum !== "string" ||
      !raw.dependency.checksum.trim() ||
      !Array.isArray(raw.attempts) ||
      !raw.attempts.length ||
      raw.attempts.some(
        (attempt) =>
          typeof attempt.endpoint !== "string" ||
          !attempt.endpoint.trim() ||
          typeof attempt.error !== "string" ||
          !attempt.error.trim(),
      )
    )
      throw Error("semantic exception lacks actual pinned external resolution failure");
  } else if (proof.category === "language-service-unsupported") {
    if (
      proof.status !== "unsupported" ||
      raw.kind !== "language-service-response/1" ||
      typeof raw.method !== "string" ||
      !raw.method.trim() ||
      !Object.hasOwn(raw, "response") ||
      (raw.response?.error?.code !== -32601 && raw.capability !== false)
    )
      throw Error("semantic exception lacks an actual unsupported service capability");
  } else throw Error("invalid semantic exception category");
}

export async function readAcceptancePolicy(root, lock, { file } = {}) {
  if (file !== undefined) return readSingleAcceptancePolicy(root, lock, file);
  const legacy = await readSingleAcceptancePolicy(root, lock, "symbols.acceptance.json");
  const bindings = validateRootAcceptances(lock);
  if (!Object.keys(bindings).length) return legacy;
  const exceptions = [...legacy.exceptions],
    ids = new Set(exceptions.map((item) => item.id)),
    roots = [];
  for (const [id, binding] of Object.entries(bindings).sort(([a], [b]) => a.localeCompare(b))) {
    const policy = await readSingleAcceptancePolicy(root, lock, binding.policy.path);
    if (policy.digest !== binding.policy.sha256 || policy.exceptions.some((item) => item.project !== id))
      throw Error("accepted root policy digest or project differs");
    for (const item of policy.exceptions) {
      if (ids.has(item.id)) throw Error("duplicate accepted semantic exception");
      ids.add(item.id);
      exceptions.push(item);
    }
    roots.push({ project: id, ...binding });
  }
  return { version: 1, exceptions, roots, digest: keyOf("root-bound-acceptance/1", legacy.digest, roots) };
}

async function readSingleAcceptancePolicy(root, lock, file) {
  relativePath(file, "semantic acceptance policy");
  if (file !== "symbols.acceptance.json" && !file.startsWith("reports/"))
    throw Error("candidate acceptance policy must be an explicit versioned report");
  let bytes;
  try {
    bytes = await readFile(path.join(root, file));
  } catch (error) {
    if (error.code === "ENOENT" && file === "symbols.acceptance.json")
      return { version: 1, exceptions: [], digest: digest("empty acceptance policy") };
    throw error;
  }
  const policy = JSON.parse(bytes);
  if (
    policy.version !== 1 ||
    !Array.isArray(policy.exceptions) ||
    Object.keys(policy).some((k) => !["version", "exceptions"].includes(k))
  )
    throw Error("invalid semantic acceptance policy");
  const ids = new Set();
  for (const item of policy.exceptions) {
    const project = lock.projects[item.project];
    if (
      !item.id ||
      ids.has(item.id) ||
      !project ||
      !sha(item.snapshot) ||
      !sha(item.request) ||
      !sha(item.sourceHash) ||
      item.request !== projectRequestKey(item.project, project) ||
      !item.context ||
      !categories.has(item.category) ||
      typeof item.reason !== "string" ||
      !item.reason.trim() ||
      !Array.isArray(item.features) ||
      !item.features.length ||
      item.features.some((x) => !features.has(x)) ||
      !sha(item.evidence?.sha256)
    )
      throw Error("invalid or stale semantic exception");
    ids.add(item.id);
    relativePath(item.file, "semantic exception file");
    if (
      item.range !== null &&
      (!Array.isArray(item.range) ||
        item.range.length !== 2 ||
        item.range.some((x) => !Number.isSafeInteger(x) || x < 0) ||
        item.range[1] <= item.range[0])
    )
      throw Error("invalid semantic exception range");
    relativePath(item.evidence.path, "semantic exception evidence");
    if (!item.evidence.path.startsWith("reports/"))
      throw Error("semantic exception evidence must be a versioned report");
    const evidenceBytes = await readFile(path.join(root, item.evidence.path));
    if (digest(evidenceBytes) !== item.evidence.sha256) throw Error("semantic exception evidence changed");
    const proof = JSON.parse(evidenceBytes);
    if (
      proof.kind !== "semantic-exception-evidence/1" ||
      !["blocked", "unsupported", "failed"].includes(proof.status) ||
      !proof.raw ||
      ["project", "request", "snapshot", "context", "file", "sourceHash", "category"].some(
        (k) => proof[k] !== item[k],
      )
    )
      throw Error("semantic exception evidence does not prove the declared context");
    validateExceptionRawEvidence(proof);
    if (item.category === "language-service-limitation") {
      if (
        ["range", "features", "variant", "captureDigest"].some(
          (key) => canonical(item[key]) !== canonical(proof[key]),
        )
      )
        throw Error("query limitation evidence differs from declared query");
      const providers = expandProviderContexts(project.configuration);
      if (
        !providers.some(
          ({ variant, provider }) =>
            (variant ?? "default") === item.variant &&
            provider.server?.sha256 === proof.raw.tool.sha256 &&
            provider.server?.version === proof.raw.tool.version,
        )
      )
        throw Error("query limitation service differs from locked variant");
    }
  }
  return { ...policy, digest: digest(bytes) };
}

export function applyAcceptancePolicy(report, lock, policy) {
  const applied = [],
    remaining = [];
  for (const failure of report.failures) {
    const project = lock.projects[failure.project];
    const providers = [
      ...(project?.configuration.providers ?? []),
      ...(project?.configuration.partialProviders ?? []),
    ];
    const configured =
      providers.some(
        (p) =>
          nativeLanguages[p.backend]?.includes(failure.language) &&
          (p.protocol === "lsp" ||
            ["rust", "java"].includes(p.backend) ||
            (["typescript", "javascript"].includes(p.backend) && p.protocol === "tsserver")),
      ) ||
      (project?.configuration.clangd && ["c", "cpp"].includes(failure.language));
    const feature =
      failure.feature ??
      (failure.reason.includes("hover")
        ? "hover"
        : failure.reason.includes("reader")
          ? "reader"
          : "navigation");
    if (failure.reason === "failed-position-query") {
      const item = policy.exceptions.find(
        (item) =>
          configured &&
          item.project === failure.project &&
          item.request === failure.request &&
          item.snapshot === failure.snapshot &&
          item.file === failure.file &&
          item.sourceHash === failure.sourceHash &&
          matchesQueryLimitation(failure, item),
      );
      if (item) applied.push({ failure, exceptionIds: [item.id] });
      else remaining.push(failure);
      continue;
    }
    const contexts = failure.contexts ?? [failure.context ?? "default"];
    const matches = contexts.map((context) =>
      policy.exceptions.find(
        (item) =>
          permitted.has(failure.reason) &&
          configured &&
          item.project === failure.project &&
          item.request === failure.request &&
          item.snapshot === failure.snapshot &&
          item.context === context &&
          item.file === failure.file &&
          item.sourceHash === failure.sourceHash &&
          item.features.includes(feature) &&
          (item.range === null ||
            (Number.isSafeInteger(failure.start) &&
              failure.start >= item.range[0] &&
              failure.end <= item.range[1])),
      ),
    );
    if (matches.length && matches.every(Boolean))
      applied.push({ failure, exceptionIds: [...new Set(matches.map((x) => x.id))] });
    else remaining.push(failure);
  }
  return {
    ...report,
    status: remaining.length
      ? "failed"
      : applied.length
        ? "requires-browser-acceptance-with-exceptions"
        : report.status === "failed"
          ? "requires-browser-acceptance"
          : report.status,
    acceptancePolicy: { digest: policy.digest, applied, unwaivedFailures: remaining.length },
    failures: remaining,
    originalFailures: report.failures,
  };
}
