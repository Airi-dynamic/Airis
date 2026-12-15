import path from "node:path";
import { lstat, readdir } from "node:fs/promises";
import { developmentChange, inside } from "./dev-inputs.mjs";
import { generationChangeSet } from "../output/generation-change-set.mjs";

// Like filesystem notifications, this is an invalidation hint, never an input
// acceptance receipt. The real compiler still freezes and authenticates bytes.
export async function developmentFileWitness(file) {
  try {
    const stat = await lstat(file, { bigint: true });
    return stat.isDirectory() ? null : [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return null;
    throw error;
  }
}
export async function developmentInputWitness(root, inputs, dynamic, managed) {
  const result = new Map(),
    visited = new Set(),
    ignored = managed.map((file) => path.resolve(root, file));
  const walk = async (file) => {
    if (
      visited.has(file) ||
      ignored.some((directory) => inside(directory, file)) ||
      path
        .relative(root, file)
        .split(path.sep)
        .some((part) => ["node_modules", ".git", ".cache"].includes(part))
    )
      return;
    visited.add(file);
    let stat;
    try {
      stat = await lstat(file, { bigint: true });
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes(error.code)) return;
      throw error;
    }
    if (stat.isDirectory()) {
      for (const name of await readdir(file)) await walk(path.join(file, name));
    } else if (developmentChange(file, inputs, dynamic, "change"))
      result.set(file, [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"));
  };
  for (const file of [...inputs.directories, ...inputs.files, ...dynamic]) await walk(file);
  return result;
}

/** Dependency discovery changes the observed scope, not the files themselves.
 * Preserve witnesses for the overlapping scope so missed concurrent edits
 * still reach reconciliation; only newly observed inputs need an initial stamp. */
export async function updateDevelopmentInputScope(witness, root, before, after, managed, isWatched) {
  for (const file of witness.keys())
    if (!developmentChange(file, after.inputs, after.dynamic, "change")) witness.delete(file);
  const additions = await developmentInputWitness(
    root,
    {
      ...after.inputs,
      directories: after.inputs.directories.filter(
        (directory) => !before.inputs.directories.some((previous) => inside(previous, directory)),
      ),
      files: after.inputs.files.filter(
        (file) => !developmentChange(file, before.inputs, before.dynamic, "change"),
      ),
    },
    new Set(
      [...after.dynamic].filter((file) => !developmentChange(file, before.inputs, before.dynamic, "change")),
    ),
    managed,
  );
  for (const [file, stamp] of additions)
    if (
      !developmentChange(file, before.inputs, before.dynamic, "change") &&
      isWatched(file) &&
      !witness.has(file)
    )
      witness.set(file, stamp);
}

export function developmentWitnessChange(before, after) {
  const changes = [];
  for (const file of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(file) === after.get(file)) continue;
    changes.push({ path: file, event: !before.has(file) ? "add" : after.has(file) ? "change" : "unlink" });
  }
  return changes.length
    ? {
        restart: true,
        reason: "reconcile",
        changeSet: generationChangeSet({ continuity: "unknown", changes, reasons: ["reconcile"] }),
      }
    : null;
}
