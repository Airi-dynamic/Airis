/** Alias sharing requires equal frozen source and compiler inputs, not names. */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { canonical, digest, keyOf } from "../../storage/content-identity.mjs";
import { validateToolchainContext } from "../symbols-toolchain.mjs";
import { relativePath } from "../symbols-contract.mjs";
export function providerSemanticSnapshot(snapshot) {
  const { project, key, digest, reused, ...inputs } = snapshot;
  return keyOf("provider-semantic-snapshot/1", inputs);
}
export async function providerSharingIdentity(
  snapshot,
  configuration,
  implementation,
  root = fileURLToPath(new URL("../../../../", import.meta.url)),
) {
  const normalized = structuredClone(configuration),
    asset = normalized.server?.sourceAsset;
  if (asset) {
    relativePath(asset.path, "shared provider tool inventory");
    if (!asset.path.startsWith("assets/symbol-dependencies/"))
      throw Error("shared tool inventory must be a versioned asset");
    const bytes = await readFile(path.join(root, asset.path));
    if (digest(bytes) !== asset.sha256) throw Error("shared provider tool inventory changed");
    const tool = JSON.parse(bytes);
    validateToolchainContext(tool, snapshot, configuration);
    if (tool.context) {
      // These two labels are already independently validated against this
      // snapshot. Platform/module/revision and every runtime/source input stay.
      const { project, snapshot: address, ...context } = tool.context;
      tool.context = context;
    }
    normalized.server.sourceAsset = { semanticInventory: digest(canonical(tool)) };
  }
  if (normalized.moduleLock) {
    const asset = normalized.moduleLock;
    relativePath(asset.path, "shared Go module lock");
    if (!asset.path.startsWith("assets/symbol-dependencies/"))
      throw Error("shared module lock must be a versioned asset");
    const bytes = await readFile(path.join(root, asset.path));
    if (digest(bytes) !== asset.sha256) throw Error("shared Go module lock changed");
    const lock = JSON.parse(bytes),
      module = normalized.module ?? ".";
    const prefix = module === "." ? "" : module + "/";
    if (
      lock.schema !== 1 ||
      lock.kind !== "go-module-lock-not-historical-source" ||
      lock.project !== snapshot.project ||
      lock.snapshot !== snapshot.digest ||
      lock.revision !== snapshot.revision ||
      lock.module !== module ||
      lock.goModSha256 !== snapshot.files[prefix + "go.mod"]?.hash ||
      lock.historicalGoSumSha256 !== snapshot.files[prefix + "go.sum"]?.hash ||
      typeof lock.goSum !== "string" ||
      digest(lock.goSum) !== lock.goSumSha256
    )
      throw Error("shared Go module lock does not prove this frozen compilation context");
    const { project, snapshot: address, ...inputs } = lock;
    normalized.moduleLock = { semanticLock: digest(canonical(inputs)) };
  }
  const source = providerSemanticSnapshot(snapshot),
    context = keyOf(normalized);
  const identity = keyOf(
    "shared-provider-capture/1",
    source,
    context,
    implementation,
    digest(await readFile(new URL(import.meta.url))),
  );
  return { identity, source, context };
}
