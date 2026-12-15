import path from "node:path";
import { lstatSync, readFileSync } from "node:fs";
import { digest } from "../../storage/content-identity.mjs";
import { fileStamp, stableTimestamp } from "../../storage/dependencies/file-stamp.mjs";

const beneath = (base, file) => file === base || file.startsWith(base + path.sep);
export const stamp = (file) => {
  try {
    return fileStamp(lstatSync(file, { bigint: true }));
  } catch (e) {
    if (["ENOENT", "ENOTDIR"].includes(e.code)) return null;
    throw e;
  }
};

/** Shared by unchanged commands and version-only updates to frozen inputs. */
export function commandExternalInputs(inputs, manifest, env) {
  const originalAlias = (file) => {
    if (!beneath(manifest.origin, file)) return false;
    const name = path.relative(manifest.origin, file).split(path.sep).join("/");
    if (
      ["srcs/.cache", "srcs/.astro", "srcs/dist", "srcs/node_modules/.cache"].some(
        (base) => name === base || name.startsWith(base + "/"),
      )
    )
      return false;
    // Deleted inputs are negative evidence in the frozen inventory. Historical
    // live-path entries for those files must not invalidate every later build.
    return manifest.selected.some((base) => name === base || name.startsWith(base + "/"));
  };
  return Object.entries(inputs ?? {})
    .filter(
      ([file]) =>
        // Receipts retain inputs of unselected collections and older live builds.
        // Original-path aliases are superseded by the command's authenticated
        // copies, not independent live dependencies of a frozen generation.
        !originalAlias(file) &&
        (!beneath(env.AIRI_COMMAND_INPUT_ROOT, file) ||
          beneath(path.join(env.AIRI_COMMAND_INPUT_ROOT, env.AIRI_COMMAND_CACHE_RELATIVE), file)),
    )
    .map(([file, known]) => [file, { ...known }]);
}

export function commandExternalInputsValid(external, diagnostics = {}) {
  for (const [file, known] of external) {
    if (stamp(file) !== known.stamp) {
      diagnostics.externalWitnessMiss = file;
      return false;
    }
    if (!known.stable) {
      if (digest(readFileSync(file)) !== known.hash || stamp(file) !== known.stamp) {
        diagnostics.externalContentMiss = file;
        return false;
      }
      known.stable = stableTimestamp(lstatSync(file, { bigint: true }));
    }
  }
  return true;
}
