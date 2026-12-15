import path from "node:path";

const events = new Set(["change", "add", "unlink", "addDir", "unlinkDir", "unknown"]);
const membershipEvents = new Set(["add", "unlink", "addDir", "unlinkDir", "unknown"]);

/** A change set is an observation, never evidence that omitted inputs are valid.
 * Input capture still authenticates bytes and accepted-generation preconditions. */
export function generationChangeSet({
  baseGeneration = null,
  changes = [],
  continuity = "unknown",
  reasons = [],
} = {}) {
  if (baseGeneration !== null && (typeof baseGeneration !== "string" || !baseGeneration))
    throw Error("invalid change-set baseline");
  if (
    !["continuous", "unknown"].includes(continuity) ||
    !Array.isArray(changes) ||
    !Array.isArray(reasons) ||
    reasons.some((reason) => typeof reason !== "string" || !reason)
  )
    throw Error("invalid generation change set");
  const paths = new Map();
  for (const value of changes) {
    if (
      !value ||
      typeof value.path !== "string" ||
      !path.isAbsolute(value.path) ||
      value.path.includes("\0") ||
      !events.has(value.event)
    )
      throw Error("invalid changed path or event");
    const file = path.normalize(value.path);
    const previous = paths.get(file);
    paths.set(
      file,
      Object.freeze({
        path: file,
        event: value.event,
        membershipChanged: Boolean(
          previous?.membershipChanged || value.membershipChanged || membershipEvents.has(value.event),
        ),
      }),
    );
  }
  return Object.freeze({
    version: 1,
    baseGeneration,
    continuity,
    changes: Object.freeze([...paths.values()].sort((a, b) => a.path.localeCompare(b.path))),
    reasons: Object.freeze([...new Set(reasons)].sort()),
  });
}

export function captureGenerationChangeSet(value) {
  if (!value || value.version !== 1) throw Error("invalid generation change-set version");
  return generationChangeSet(value);
}

/** Preserve all paths across superseded requests. Conflicting baselines lose
 * precision instead of inventing an edit relative to an unaccepted generation. */
export function mergeGenerationChangeSets(before, after) {
  if (!before) return after ? captureGenerationChangeSet(after) : undefined;
  if (!after) return captureGenerationChangeSet(before);
  before = captureGenerationChangeSet(before);
  after = captureGenerationChangeSet(after);
  const sameBase = before.baseGeneration === after.baseGeneration;
  return generationChangeSet({
    baseGeneration: sameBase ? before.baseGeneration : null,
    continuity:
      sameBase && before.continuity === "continuous" && after.continuity === "continuous"
        ? "continuous"
        : "unknown",
    changes: [...before.changes, ...after.changes],
    reasons: [...before.reasons, ...after.reasons],
  });
}
