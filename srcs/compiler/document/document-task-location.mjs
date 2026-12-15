import path from "node:path";
import { validateDocumentRevisions } from "../../scripts/authoring/source/document-revision-contract.mjs";
import { sourceExcerptAuditIdentity } from "../source/verification/source-excerpt-audit-identity.mjs";
import { REVIEW_NATIVE_DELIVERY } from "../review/review-web-unit.mjs";

/** Opt-in logical document address. All durable plan occurrences and compiler
 * resource addresses use this namespace; only admission reads physical files.
 * Legacy callers retain their physical-path identity and cannot alias a plan
 * produced under this contract. */
export function documentTaskLocation(task, { includeImages = true } = {}) {
  if (task.documentPath === undefined)
    return {
      sourcePath: task.sourcePath,
      revision: task.revision,
      images: task.assetBytes === undefined ? undefined : { assetBytes: task.assetBytes },
    };
  const sourcePath = task.documentPath;
  if (
    typeof sourcePath !== "string" ||
    !path.isAbsolute(sourcePath) ||
    sourcePath.includes("\0") ||
    path.normalize(sourcePath) !== sourcePath ||
    typeof task.sourcePath !== "string" ||
    !path.isAbsolute(task.sourcePath)
  )
    throw Error("invalid logical document location");
  if (
    includeImages &&
    (!task.assetBytes || typeof task.assetBytes !== "object" || Array.isArray(task.assetBytes))
  )
    throw Error("logical document location requires captured image bytes");
  const physical = path.dirname(task.sourcePath),
    logical = path.dirname(sourcePath),
    assetBytes = Object.create(null);
  for (const [file, bytes] of includeImages ? Object.entries(task.assetBytes) : []) {
    if (!path.isAbsolute(file)) throw Error("captured image address must be absolute");
    const relative = path.relative(physical, file),
      target = path.resolve(logical, relative);
    // Resolving through / must not silently collapse distinct outside resources.
    if (path.relative(logical, target) !== relative || Object.hasOwn(assetBytes, target))
      throw Error("image address escapes logical document namespace");
    assetBytes[target] = bytes;
  }
  let revision = task.revision;
  if (revision) {
    const { sourceRoot, revisions = [], defaultBranch = "master", ...rest } = revision;
    const errors = validateDocumentRevisions(revisions, defaultBranch);
    if (errors.length) throw Error(errors.join("\n"));
    if (revisions.length && !sourceRoot) throw Error("版本标签缺少文档根目录");
    const entry = sourceRoot ? path.relative(sourceRoot, task.sourcePath).split(path.sep).join("/") : null;
    revision = {
      ...rest,
      defaultBranch,
      sourceRoot: logical,
      revisions: revisions
        .filter((r) => r.entry === entry)
        .map((r) => ({ ...r, entry: path.basename(sourcePath) })),
    };
  }
  return { sourcePath, revision, images: { assetBytes }, locationVersion: 1 };
}
export function documentCacheParameters(task, commentRules) {
  const { sourcePath, revision, locationVersion } = documentTaskLocation(task, { includeImages: false });
  return {
    path: sourcePath,
    revision,
    title: task.title,
    pipeline: task.pipeline,
    ...(task.pipeline === "review" ? { reviewDelivery: REVIEW_NATIVE_DELIVERY } : {}),
    ...(task.checks ? { checks: task.checks } : {}),
    symbols: task.symbolKey ?? null,
    ...(task.sourceExcerptAudit
      ? { sourceExcerptAudit: sourceExcerptAuditIdentity(task.sourceExcerptAudit) }
      : {}),
    ...(task.qualityAlgorithm
      ? { qualityInputVersion: 1 }
      : {
          ...(task.authoredAudit
            ? { authoredAudit: [task.authoredAudit.key, task.authoredAudit.status] }
            : {}),
          commentRules,
          commentReview: task.commentReview === "preview" ? "preview" : "strict",
        }),
    ...(locationVersion ? { locationVersion } : {}),
  };
}
