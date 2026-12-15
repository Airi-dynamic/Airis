/** Explicit immutable copied input-directory leases, never links to origin. */
import path from "node:path";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { fileStamp } from "../../storage/dependencies/file-stamp-identity.mjs";
// Keep the largest, most stable dependencies at the front. Capture uses
// the same order to avoid retaining a growing chain of snapshot owners.
export const copiedDependencyDirectories = Object.freeze([
  "srcs/node_modules",
  "assets/symbol-dependencies",
  "config/source-objects",
  "config/source-locks",
]);
const allowed = new Set(copiedDependencyDirectories);
export function shareableCopiedInputDirectory(relative) {
  // Source paths are lexical under the current frozen root, not realpaths into
  // an old document revision. Only copied directory leases qualify; authored
  // symlinks crossing a subtree are excluded by the capture-side proof.
  return (
    allowed.has(relative) ||
    (relative.startsWith("docs/") &&
      relative.split("/").every((part) => part && part !== "." && part !== ".." && !part.includes("\\")))
  );
}
/** Opaque dependencies can only share their declared outer directory. Avoid
 * walking every package ancestor merely to rediscover that same candidate. */
export function copiedInputDirectoryAncestors(relative) {
  for (const base of allowed) if (relative.startsWith(base + "/")) return [base];
  const found = [];
  if (relative.startsWith("docs/"))
    for (let parent = path.posix.dirname(relative); parent !== "."; parent = path.posix.dirname(parent))
      if (shareableCopiedInputDirectory(parent)) found.push(parent);
  return found;
}
const manifests = new Map();
function manifest(file) {
  const stamp = fileStamp(lstatSync(file, { bigint: true }));
  let known = manifests.get(file);
  if (!known || known.stamp !== stamp) {
    // Directory leases need only this tiny header, not 60k per-file records.
    const { abi, identity, origin, sharedDirectories, bases } = JSON.parse(readFileSync(file, "utf8"));
    known = { stamp, value: { abi, identity, origin, sharedDirectories, bases } };
    manifests.set(file, known);
    while (manifests.size > 8) manifests.delete(manifests.keys().next().value);
  }
  return known.value;
}
export function frozenDependencyDirectory(file, env = process.env) {
  if (!env.AIRI_COMMAND_INPUT_MANIFEST || !env.AIRI_COMMAND_INPUT_ROOT || !env.AIRI_COMMAND_INPUT_SNAPSHOT)
    return false;
  const relative = path.relative(env.AIRI_COMMAND_INPUT_ROOT, path.resolve(file)).split(path.sep).join("/");
  if (!shareableCopiedInputDirectory(relative)) return false;
  const proof = manifest(env.AIRI_COMMAND_INPUT_MANIFEST),
    current = realpathSync(env.AIRI_COMMAND_INPUT_ROOT);
  if (
    proof.abi !== "command-input-snapshot/1" ||
    proof.identity !== env.AIRI_COMMAND_INPUT_SNAPSHOT ||
    path.dirname(env.AIRI_COMMAND_INPUT_MANIFEST) !== current ||
    !proof.sharedDirectories?.includes(relative)
  )
    throw Error("unproved frozen dependency directory");
  const storage = path.dirname(current),
    target = realpathSync(file);
  if (
    !["command-inputs", "semantic-inputs"].some(
      (namespace) => storage === path.join(proof.origin, ".cache", namespace),
    )
  )
    throw Error("frozen dependency directory escapes copied snapshots");
  const owner = (proof.bases ?? []).find((base) => target === path.join(base, relative));
  if (
    !owner ||
    path.dirname(owner) !== storage ||
    !/^snapshot-[a-f0-9]{20}-[A-Za-z0-9]+$/u.test(path.basename(owner))
  )
    throw Error("frozen dependency directory escapes copied snapshots");
  const prior = manifest(path.join(owner, "command-inputs.json"));
  if (
    prior.abi !== "command-input-snapshot/1" ||
    prior.origin !== proof.origin ||
    !path.basename(owner).startsWith("snapshot-" + prior.identity?.slice(0, 20) + "-") ||
    !lstatSync(target).isDirectory()
  )
    throw Error("invalid frozen dependency owner");
  return true;
}

/** Configuration discovery runs before a child environment is installed.
 * Derive the same lease identity from an explicitly supplied captured root. */
export function frozenDirectoryAtRoot(file, root) {
  const physical = realpathSync(root);
  if (!/^snapshot-[a-f0-9]{20}-[A-Za-z0-9]+$/u.test(path.basename(physical))) return false;
  const manifestPath = path.join(physical, "command-inputs.json"),
    proof = manifest(manifestPath);
  return frozenDependencyDirectory(file, {
    AIRI_COMMAND_INPUT_ROOT: root,
    AIRI_COMMAND_INPUT_MANIFEST: manifestPath,
    AIRI_COMMAND_INPUT_SNAPSHOT: proof.identity,
  });
}
