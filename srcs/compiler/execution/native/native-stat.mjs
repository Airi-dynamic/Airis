/** Optional local acceleration. Missing or incompatible binaries retain the
 * portable JS path; only the explicit build helper invokes a C++ toolchain. */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { digest } from "../../storage/cache/native-digest.mjs";
import { loadProjectSettings } from "../../../scripts/config-runtime.mjs";
export const nativeStatSource = fileURLToPath(new URL("./native-stat.cc", import.meta.url));
export function nativeStatBindingFile() {
  const identity = digest(readFileSync(nativeStatSource));
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  const cache = loadProjectSettings(root).site.buildCacheDir;
  return path.resolve(
    root,
    cache,
    "compiler-native",
    process.platform + "-" + process.arch + "-napi8-" + identity,
    "stat.node",
  );
}
let loadedBindingFile;
function loadNativeStat() {
  if (process.env.AIRI_COMPILER_NATIVE_STAT === "0" || !["linux", "darwin"].includes(process.platform))
    return null;
  try {
    const file = nativeStatBindingFile(),
      binding = createRequire(import.meta.url)(file);
    if (typeof binding.matching !== "function") return null;
    loadedBindingFile = file;
    return binding;
  } catch {
    return null;
  }
}
export let nativeStat = loadNativeStat();
// Only this API observes loss in its own kernel queue. fs.watch callbacks (and
// a later sentinel callback) cannot certify that earlier events were complete.
// Handles are opaque type-tagged objects with explicit close and a GC finalizer.
const directoryObserver = (binding) =>
  process.platform === "linux" &&
  [
    "matchingFiles",
    "matchingDirectories",
    "observeDirectories",
    "observeAdd",
    "observeFiles",
    "observeDrain",
    "observeClose",
  ].every((name) => typeof binding?.[name] === "function")
    ? binding
    : null;
export let nativeDirectoryObserver = directoryObserver(nativeStat);
const attemptedPreparation = new Set();
/** Prepare the optional kernel in the mutable origin before acquisition. The
 * frozen runtime later reads the same source-keyed binary through its derived
 * cache link. Toolchain absence never changes compiler results. */
export function prepareNativeStat() {
  if (process.env.AIRI_COMPILER_NATIVE_STAT === "0" || !["linux", "darwin"].includes(process.platform))
    return false;
  const output = nativeStatBindingFile();
  if (nativeStat && loadedBindingFile === output && (process.platform !== "linux" || nativeDirectoryObserver))
    return true;
  nativeStat = loadNativeStat();
  nativeDirectoryObserver = directoryObserver(nativeStat);
  if (nativeStat && (process.platform !== "linux" || nativeDirectoryObserver)) return true;
  if (attemptedPreparation.has(output)) return false;
  attemptedPreparation.add(output);
  try {
    execFileSync(
      process.execPath,
      [fileURLToPath(new URL("../../../scripts/build-native-stat.mjs", import.meta.url))],
      { stdio: "ignore" },
    );
    nativeStat = loadNativeStat();
    nativeDirectoryObserver = directoryObserver(nativeStat);
    return !!nativeStat;
  } catch {
    return false;
  }
}
