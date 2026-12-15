/** Initialization is native evidence, not inferred from normalized features.
 * A cached handshake permits raw checkpoint projection without spawning a
 * server; every real file session still checks the returned capabilities. */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { keyOf, digest } from "../../storage/content-identity.mjs";
import { atomicWrite } from "../../storage/store.mjs";
const schema = "ClangdInitializationCapture/1";
export function clangdInitializationKey(context) {
  return keyOf(schema, context);
}
export function validClangdInitialization(result) {
  return (
    !!result &&
    typeof result === "object" &&
    !Array.isArray(result) &&
    !!result.capabilities &&
    typeof result.capabilities === "object" &&
    !Array.isArray(result.capabilities) &&
    Array.isArray(result.capabilities.semanticTokensProvider?.legend?.tokenTypes) &&
    result.capabilities.semanticTokensProvider.legend.tokenTypes.length > 0 &&
    result.capabilities.semanticTokensProvider.legend.tokenTypes.every((v) => typeof v === "string")
  );
}
export async function readClangdInitialization({ cache, store, context }) {
  const key = clangdInitializationKey(context);
  try {
    const ref = JSON.parse(await readFile(path.join(cache, "clangd-initialization", key + ".json")));
    if (ref.key !== key || !/^[a-f0-9]{64}$/.test(ref.digest ?? "")) return null;
    const bytes = await store.get(ref.digest);
    if (!bytes || digest(bytes) !== ref.digest) return null;
    const capture = JSON.parse(bytes);
    if (
      capture.schema !== schema ||
      capture.key !== key ||
      keyOf(capture.context) !== keyOf(context) ||
      !validClangdInitialization(capture.result)
    )
      return null;
    return capture.result;
  } catch {
    return null;
  }
}
export async function saveClangdInitialization({ cache, store, context, result }) {
  if (!validClangdInitialization(result)) throw Error("invalid native clangd initialization");
  const key = clangdInitializationKey(context),
    root = await store.put(Buffer.from(JSON.stringify({ schema, key, context, result })));
  await atomicWrite(
    path.join(cache, "clangd-initialization", key + ".json"),
    JSON.stringify({ key, digest: root }),
  );
  return root;
}
