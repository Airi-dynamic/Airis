/** Generated build data is not an authored input or an installed dependency. */
import path from "node:path";
import { lstatSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { fileStamp } from "../../storage/dependencies/file-stamp.mjs";

export const ignoredInputName = (name) =>
  name === "__pycache__" || name === ".DS_Store" || /\.py[co]$/u.test(name);
export function commandInputExclusions(config = {}) {
  // Agent skills are independently installed resources, not document/index
  // inputs. Never resolve their external installation links.
  const names = [
    ".codex/skills",
    "srcs/tests",
    "srcs/.cache",
    "srcs/.astro",
    "srcs/dist",
    "srcs/node_modules/.cache",
    "srcs/node_modules/.astro",
    "srcs/node_modules/.astro-dev",
    "srcs/node_modules/.astro-check",
    ...Object.values(config.site?.cacheDir ?? {}),
  ];
  for (const name of names)
    if (
      typeof name !== "string" ||
      !name ||
      path.isAbsolute(name) ||
      name.includes("\\") ||
      name.split("/").some((part) => !part || part === "." || part === "..")
    )
      throw Error("invalid generated command input exclusion");
  return Object.freeze([...new Set(names)].sort());
}
const exclusionSets = new WeakMap();
export function excludedCommandInput(name, exclusions) {
  // Hundreds of tool/test exclusions must not be scanned for every dependency
  // file. Only immutable lists may be memoized: mutable callers retain the
  // old live-list semantics, including exclusions appended after a first read.
  if (!Object.isFrozen(exclusions))
    return exclusions.some((base) => name === base || name.startsWith(base + "/"));
  let prefixes = exclusionSets.get(exclusions);
  if (!prefixes) exclusionSets.set(exclusions, (prefixes = new Set(exclusions)));
  if (prefixes.has(name)) return true;
  for (let end = name.indexOf("/"); end !== -1; end = name.indexOf("/", end + 1))
    if (prefixes.has(name.slice(0, end))) return true;
  return false;
}

export function commandDirectoryEntries(root, name, exclusions) {
  return readdirSync(path.join(root, name))
    .filter(
      (child) =>
        !ignoredInputName(child) &&
        !excludedCommandInput(!name || name === "." ? child : name + "/" + child, exclusions),
    )
    .sort();
}
/** A generated child appearing/disappearing may change its parent's stamp.
 * Compare filtered membership there; ordinary file witnesses still verify every
 * included file. A real new package or source child continues to invalidate. */
export function commandDirectoriesMatch(manifest) {
  if (!manifest.directoryStamps) return false;
  try {
    for (const [name, known] of Object.entries(manifest.directoryStamps)) {
      const info = lstatSync(path.join(manifest.origin, name), { bigint: true });
      if (!info.isDirectory()) return false;
      if (fileStamp(info) === known) continue;
      const entries = manifest.directoryEntries?.[name];
      if (
        !entries ||
        JSON.stringify(
          commandDirectoryEntries(manifest.origin, name, manifest.excludedPaths ?? commandInputExclusions()),
        ) !== JSON.stringify(entries)
      )
        return false;
    }
    return true;
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return false;
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] !== "--exclusions") throw Error("usage: command-input-scope.mjs --exclusions ROOT");
  const root = path.resolve(process.argv[3] ?? process.cwd());
  const { loadProjectConfig } = await import("../../../scripts/config-runtime.mjs");
  console.log(JSON.stringify(commandInputExclusions(loadProjectConfig(root))));
}
