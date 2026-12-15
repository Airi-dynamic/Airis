import { documentBuildScope } from "../document/document-build-scope.mjs";
// A development candidate selects semantic answers only. It is not an
// accepted source/build-context migration and cannot rewrite author evidence.
// Locked publication still consumes this same accepted provenance lock.
export function sourceReviewLockPath() {
  return "symbols.lock.json";
}
export function validateCandidatePreviewBuild(options, { output, primaryOutput } = {}) {
  if (options.candidateSymbolLock === undefined) return;
  if (
    options.semanticAdmission !== "development" ||
    options.symbols !== "required" ||
    options.retryIndex ||
    !Array.isArray(options.documents) ||
    !options.documents.length ||
    !/^config\/semantic-candidates\/[A-Za-z0-9][A-Za-z0-9._-]*\.json$/u.test(options.candidateSymbolLock)
  )
    throw Error(
      "candidate lock requires exact document selection, explicit development, required symbols and a frozen config/semantic-candidates JSON path without index retry",
    );
  if (output !== undefined && (!primaryOutput || output === primaryOutput))
    throw Error("candidate preview must use an isolated output, never the primary publish directory");
}
export function resolveMapDelivery(options, config) {
  const mode = options.mapDelivery ?? config.site.mapDelivery ?? "live";
  if (!["live", "prebuilt"].includes(mode)) throw Error("map delivery must be live or prebuilt");
  return mode;
}

export function parseBuildOptions(argv) {
  // Source/configuration recipes are frozen; semantic outputs are local caches.
  // Degraded source-only fallback still requires explicit development.
  const options = {
    audience: "local",
    collections: [],
    force: false,
    verify: "fast",
    verifyOnly: false,
    semanticAdmission: "configured",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (
      arg === "--audience" ||
      arg === "--collection" ||
      arg === "--document" ||
      arg === "--profile" ||
      arg === "--map-delivery" ||
      arg === "--verify" ||
      arg === "--symbols" ||
      arg === "--version-authority" ||
      arg === "--semantic-admission" ||
      arg === "--candidate-symbol-lock"
    ) {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw Error(`missing value for ${arg}`);
      if (arg === "--collection") options.collections.push(value);
      else if (arg === "--document") (options.documents ??= []).push(value);
      else if (arg === "--map-delivery") options.mapDelivery = value;
      else if (arg === "--semantic-admission") options.semanticAdmission = value;
      else if (arg === "--version-authority") options.versionAuthority = value;
      else if (arg === "--candidate-symbol-lock") options.candidateSymbolLock = value;
      else options[arg.slice(2)] = value;
    } else if (arg === "--all") options.all = true;
    else if (arg === "--allow-missing-context") options.allowMissingContext = true;
    else if (arg === "--pre-allow-missing-context") options.preContextCompatibility = true;
    else if (arg === "--preview") options.commentReview = "preview";
    else if (arg === "--force") options.force = true;
    else if (arg === "--explain") options.explain = true;
    else if (arg === "--retry-index") options.retryIndex = true;
    else if (arg === "--verify-only") options.verifyOnly = true;
    else if (arg === "--retain-document-inputs") options.developmentDemand = true;
    else if (arg === "--verbose") options.verbose = true;
    else if (arg === "--allow-unreasoned-comment-skip") throw Error("正式构建不允许绕过注释质量检查");
    else throw Error(`unknown build option: ${arg}`);
  }
  if (options.mapDelivery !== undefined && !["live", "prebuilt"].includes(options.mapDelivery))
    throw Error("map delivery must be live or prebuilt");
  if (!["local", "publish"].includes(options.audience)) throw Error("audience must be local or publish");
  if (
    options.versionAuthority !== undefined &&
    (options.audience !== "publish" || !["read", "write"].includes(options.versionAuthority))
  )
    throw Error("invalid publication version authority mode");
  if (options.preContextCompatibility) options.allowMissingContext = true;
  assertContextBuildMode(options);
  if (options.verifyOnly && !argv.includes("--verify")) options.verify = "full";
  if (!["fast", "full"].includes(options.verify)) throw Error("verify must be fast or full");
  if (options.symbols !== undefined && !["off", "required"].includes(options.symbols))
    throw Error("symbols must be off or required");
  if (
    options.semanticAdmission !== undefined &&
    !["development", "locked", "configured"].includes(options.semanticAdmission)
  )
    throw Error("semantic admission must be configured, development or locked");
  if (options.semanticAdmission === "locked" && options.retryIndex)
    throw Error("locked publication cannot retry/recollect indexes");
  validateCandidatePreviewBuild(options);
  if (options.all && (options.collections.length || options.documents?.length))
    throw Error("--all cannot be combined with --collection or --document");
  options.collections = [...new Set(options.collections)].sort();
  const scope = documentBuildScope(options);
  if (scope) {
    options.documents = scope.documents;
    options.collections = scope.collections;
  }
  return options;
}

export function assertContextBuildMode({
  allowMissingContext,
  preContextCompatibility,
  commentReview,
  audience,
  verifyOnly,
}) {
  if (preContextCompatibility) {
    if (!allowMissingContext || commentReview !== "preview" || verifyOnly)
      throw Error("--pre-allow-missing-context 仅用于 PRE 预发布构建");
  } else if (allowMissingContext === true && (audience === "publish" || verifyOnly))
    throw Error("--allow-missing-context 仅用于本地调试构建");
}

export function requireBuildScope(options) {
  if (!options.all && !options.collections.length && !options.documents?.length)
    throw Error("请指定 --collection 或 --document；全量构建须显式使用 --all（make 使用 ALL=1）");
}
