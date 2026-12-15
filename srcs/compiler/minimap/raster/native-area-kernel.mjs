/** Optional exact arithmetic; preparation is explicit, never triggered by pixels. */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { digest, keyOf } from "../../storage/content-identity.mjs";

export const nativeAreaSource = fileURLToPath(new URL("./native-area-kernel.cc", import.meta.url));
export const nativeAreaFlags = Object.freeze([
  "-std=c++17",
  "-O3",
  "-fno-fast-math",
  "-ffp-contract=off",
  "-DNAPI_VERSION=8",
]);
export const nativeAreaIdentity = keyOf(
  "native-area-exact/1",
  digest(readFileSync(nativeAreaSource)),
  nativeAreaFlags,
);
export const nativeAreaSupported = () =>
  ["linux", "darwin"].includes(process.platform) &&
  ["x64", "arm64"].includes(process.arch) &&
  process.env.AIRI_COMPILER_NATIVE_AREA !== "0";
export function nativeAreaBindingFile() {
  const root = path.resolve(fileURLToPath(new URL("../../../../", import.meta.url))),
    // The bootstrap cache path also owns dependency installation and frozen cache links.
    cache = JSON.parse(readFileSync(path.join(root, "config/bootstrap.json"), "utf8")).site.buildCacheDir;
  return path.join(
    root,
    cache,
    "compiler-native",
    process.platform + "-" + process.arch + "-napi8-" + nativeAreaIdentity,
    "area.node",
  );
}
const require = createRequire(import.meta.url);
function load(refresh = false) {
  if (!nativeAreaSupported()) return null;
  try {
    const file = nativeAreaBindingFile();
    if (refresh) delete require.cache[file];
    const value = require(file);
    return ["prefix", "create", "step", "close"].every((name) => typeof value?.[name] === "function")
      ? value
      : null;
  } catch {
    return null;
  }
}
export let nativeAreaKernel = load();
export const refreshNativeAreaKernel = () => (nativeAreaKernel = load(true));

/** JS retains the original asynchronous one-source-at-a-time load and memo. */
export async function reduceNativeArea(
  { plan, width, height, divisor, sourceDivisor, load, signal, onMemory },
  prefix,
) {
  const kernel = nativeAreaKernel,
    context = kernel.create({ plan, width, height, divisor, sourceDivisor });
  try {
    let next = kernel.step(context);
    while (typeof next === "string") {
      signal?.throwIfAborted();
      let decoded = await load(next);
      if (decoded.width !== width) throw Error("Canonical source width differs from target");
      let source = prefix(decoded.data, decoded.width, decoded.height);
      onMemory({
        sourceRawBytes: decoded.data.length,
        prefixBytes: source.prefix.byteLength,
        outputRawBytes: width * height * 4,
        rowBytes: width * 4 * 8,
      });
      signal?.throwIfAborted();
      next = kernel.step(context, source.prefix, source.width, source.height);
      source = null;
      decoded = null;
    }
    signal?.throwIfAborted();
    return next;
  } finally {
    kernel.close(context);
  }
}
