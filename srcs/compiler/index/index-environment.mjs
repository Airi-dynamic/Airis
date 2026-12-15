/** Cheap availability witness for declared native tools/dependencies. Source
 * content belongs to the frozen input digest, not this mutable observation. */
import path from "node:path";
import { stat, readFile } from "node:fs/promises";
import { keyOf, digest } from "../storage/content-identity.mjs";
import { relativePath } from "../symbols/symbols-contract.mjs";

async function declaredRuntimePaths(root, asset) {
  relativePath(asset.path, "toolchain asset");
  if (!asset.path.startsWith("assets/symbol-dependencies/")) throw Error("unsafe toolchain asset location");
  let bytes;
  try {
    bytes = await readFile(path.join(root, asset.path));
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return [];
    throw error;
  }
  if (digest(bytes) !== asset.sha256) return [];
  let manifest;
  try {
    manifest = JSON.parse(bytes);
  } catch {
    return [];
  }
  // This is availability, not toolchain authentication. The provider still
  // verifies the complete declared inventory before collecting. Do not stat
  // every library file on a hot command merely to observe its entry points.
  const paths = [],
    entryPoints = new Set(["package.json", "lib/tsserver.js", "lib/_tsserver.js", "lib/typescript.js"]);
  for (const runtime of Array.isArray(manifest.roots) ? manifest.roots : []) {
    if (typeof runtime.root !== "string" || !path.isAbsolute(runtime.root)) continue;
    paths.push(runtime.root);
    for (const file of Array.isArray(runtime.files) ? runtime.files : []) {
      if (!entryPoints.has(file.path)) continue;
      paths.push(path.join(runtime.root, file.path));
      if (file.path.startsWith("lib/")) paths.push(path.join(runtime.root, "lib"));
    }
  }
  return paths;
}

export async function environmentStamp(file) {
  try {
    const s = await stat(file, { bigint: true });
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].map(String).join(":");
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return null;
    throw error;
  }
}
export async function observeIndexEnvironment(root, project) {
  const paths = new Set(),
    assets = [];
  const pathFields = new Set([
    "command",
    "binary",
    "executable",
    "interpreter",
    "root",
    "directory",
    "cwd",
    "args",
    "path",
    "pythonPath",
    "tsdk",
    "configurationDirectory",
    "mavenRepository",
    "GOROOT",
    "CARGO_HOME",
    "RUSTUP_HOME",
    "JAVA_HOME",
    "VIRTUAL_ENV",
  ]);
  const pathLists = new Set(["PATH", "PYTHONPATH", "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH"]);
  const visit = (value, field) => {
    if (Array.isArray(value)) for (const child of value) visit(child, field);
    else if (typeof value === "string" && pathLists.has(field)) {
      for (const directory of value.split(path.delimiter))
        if (path.isAbsolute(directory)) paths.add(directory);
    } else if (typeof value === "string" && path.isAbsolute(value) && pathFields.has(field)) paths.add(value);
    else if (value && typeof value === "object") {
      if (field === "toolchainAsset") assets.push(value);
      for (const [key, child] of Object.entries(value)) visit(child, key);
    }
  };
  visit(project.configuration);
  for (const asset of assets) for (const file of await declaredRuntimePaths(root, asset)) paths.add(file);
  // Negative dependencies matter too: installing a previously missing binary
  // immediately invalidates cooldown, without starting a service on a hit.
  const observations = await Promise.all(
    [...paths].sort().map(async (file) => ({ file, stamp: await environmentStamp(file) })),
  );
  let sourceError = null,
    tree = project.treeDigest ?? null;
  if (project.kind === "local") {
    try {
      tree = await (await import("../symbols/symbols-snapshot.mjs")).localTreeDigest(root, project);
      if (tree !== project.treeDigest)
        sourceError = `${project.root}: local tree differs from locked identity; old semantic answers are disabled`;
    } catch (error) {
      const { fatalPreparationFailure } = await import("../authoring/comments/gate-policy.mjs");
      if (fatalPreparationFailure(error)) throw error;
      sourceError = error.message;
    }
  }
  return { identity: keyOf(observations, tree), observations, sourceError };
}
export function indexPreparationSummary(gates = {}) {
  const entries = Object.values(gates).flatMap((value) => value?.semantics ?? []);
  const retries = entries
    .filter((g) => g.state === "degraded" && Number.isFinite(g.retryAt))
    .map((g) => g.retryAt);
  const observations = [
    ...new Map(entries.flatMap((g) => g.environment ?? []).map((o) => [o.file, o])).values(),
  ];
  return { retryAt: retries.length ? Math.min(...retries) : null, observations };
}
export async function indexPreparationReusable(summary, now = Date.now()) {
  if (!summary) return true;
  if (summary.retryAt != null && now >= summary.retryAt) return false;
  return (
    await Promise.all(
      (summary.observations ?? []).map(async (o) => (await environmentStamp(o.file)) === o.stamp),
    )
  ).every(Boolean);
}
