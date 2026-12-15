/** Reuse the command snapshot/pin implementation for a live audit's execution
 * closure. Callers supply the observed runtime epoch; Markdown is never copied. */
import path from "node:path";
import { realpath } from "node:fs/promises";
import { captureCommandInputs, pruneCommandInputs } from "../../command/inputs/command-input-snapshot.mjs";
import { pinPendingCommandInputs } from "../../command/inputs/command-pending-input-pins.mjs";
import { acquireCommandInputLock } from "../../command/inputs/command-acquisition-lock.mjs";
import { dependencyDigest, snapshotClosure } from "../../storage/dependencies/algorithm-keys.mjs";
import { phasePackageKey } from "../../storage/dependencies/phase-package-key.mjs";
import { keyOf } from "../../storage/store.mjs";
import { requestResourceMaintenance } from "../../execution/resources/resource-queue.mjs";
const captures = new Map();

export async function observeLiveAuditRuntime(root, snapshot, installedFiles, producerPackages = []) {
  const closure = await snapshotClosure(
    snapshot,
    [
      "source-document-worker.mjs",
      "authoring/comments/authored-code-worker.mjs",
      "frozen-package-imports.mjs",
      "frozen-package-resolver.mjs",
    ].map((file) => path.join(root, "srcs/compiler", file)),
  );
  const lock = path.join(root, "srcs/package-lock.json");
  const expectedInputs = new Map(
    await Promise.all(
      ["project.yaml", "config/bootstrap.json", "srcs/package.json", "srcs/package-lock.json"].map(
        async (name) => {
          const file = path.join(root, name);
          return [file, await snapshot.capture(file)];
        },
      ),
    ),
  );
  const installedInputs = new Map();
  const identity = await phasePackageKey(root, snapshot, closure, expectedInputs.get(lock).hash, {
    installedFiles,
    installedInputs,
  });
  // A package install may add or remove paths between the proof and runtime
  // observations. The snapshot checks bytes, so compare package membership too.
  for (const packages of producerPackages)
    for (const [directory, files] of packages)
      if (keyOf(files) !== keyOf(installedInputs.get(directory) ?? null))
        return { changedInput: path.relative(root, directory) };
  const dependencyInputs = new Map();
  for (const [directory, files] of installedInputs)
    for (const [name, hash] of files) dependencyInputs.set(path.join(directory, name), { hash });
  return { closure, identity, dependencyInputs, expectedInputs };
}

export async function retainLiveAuditRuntime({
  root,
  closure,
  identity,
  dependencyInputs,
  expectedInputs = [],
  changedInput,
  signal,
  metrics = {},
  capture = captureCommandInputs,
  pin = pinPendingCommandInputs,
  requestMaintenance = requestResourceMaintenance,
} = {}) {
  signal?.throwIfAborted();
  if (changedInput) {
    metrics.stale = (metrics.stale ?? 0) + 1;
    return { status: "pending", reason: "audit-runtime-input-changed", file: changedInput };
  }
  if (!(closure instanceof Map) || !identity || !(dependencyInputs instanceof Map) || !dependencyInputs.size)
    return { status: "pending", reason: "audit-runtime-observation-unavailable" };
  root = await realpath(root);
  const observed = new Map(
    [...closure, ...expectedInputs, ...dependencyInputs].map(([file, value]) => [
      path.relative(root, path.resolve(root, file)).split(path.sep).join("/"),
      dependencyDigest(value),
    ]),
  );
  if ([...observed.keys()].some((file) => !file || file.startsWith("../") || path.isAbsolute(file)))
    throw Error("audit runtime input escapes root");
  if (
    !observed.has("project.yaml") ||
    !observed.has("srcs/package.json") ||
    !observed.has("srcs/package-lock.json") ||
    !observed.has("srcs/compiler/frozen-package-imports.mjs") ||
    !observed.has("srcs/compiler/frozen-package-resolver.mjs")
  )
    return { status: "pending", reason: "audit-runtime-configuration-unobserved" };
  const key = keyOf(
    identity,
    [...observed].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  const directory = path.join(root, ".cache/command-inputs");
  const release = await acquireCommandInputLock(path.join(directory, "command.lock"), { signal });
  let needsMaintenance = false;
  try {
    signal?.throwIfAborted();
    let known = captures.get(root),
      created = false;
    if (
      known &&
      !(await realpath(known.capture.root).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      }))
    )
      known = undefined;
    if (known?.key !== key) {
      // Only explicitly observed files enter the runtime. In particular, do not
      // scan node_modules/config and admit previously unobserved bytes. The caller
      // supplies the complete installed package/config closure, including manifests.
      const paths = [...observed.keys()];
      const started = performance.now();
      const result = await capture({
        root,
        directory,
        paths,
        previousManifest: known?.capture.manifest,
        previousRoot: known?.capture.root,
        retainOriginInventory: false,
      });
      metrics.captures = (metrics.captures ?? 0) + 1;
      metrics.captureMs = (metrics.captureMs ?? 0) + performance.now() - started;
      metrics.capturedFiles = (metrics.capturedFiles ?? 0) + result.manifest.files.length;
      metrics.clonedFiles = (metrics.clonedFiles ?? 0) + (result.manifest.clonedFiles ?? 0);
      metrics.inventoryBytes = (metrics.inventoryBytes ?? 0) + (result.manifest.bytes ?? 0);
      const records = new Map(result.manifest.files.map((file) => [file.name, file.hash ?? null]));
      const unobserved = [...records.keys()].find((file) => !observed.has(file));
      const changed = [...observed].find(([file, hash]) => (records.get(file) ?? null) !== hash)?.[0];
      if (unobserved || changed) {
        const file = unobserved ?? changed;
        metrics.stale = (metrics.stale ?? 0) + 1;
        needsMaintenance =
          (await pruneCommandInputs({ root, directory, current: result.root, keep: 1 })).removed.length > 0;
        return { status: "pending", reason: "audit-runtime-input-changed", file };
      }

      created = true;
      known = { key, capture: result };
      captures.delete(root);
      captures.set(root, known);
      while (captures.size > 8) captures.delete(captures.keys().next().value);
    }
    if (!created) metrics.reuses = (metrics.reuses ?? 0) + 1;
    signal?.throwIfAborted();
    const retained = await pin({ root, directory, capture: known.capture });
    if (signal?.aborted) {
      await retained.release();
      signal.throwIfAborted();
    }
    if (created) {
      const started = performance.now();
      try {
        const result = await pruneCommandInputs({ root, directory, current: known.capture.root, keep: 2 });
        metrics.retired = (metrics.retired ?? 0) + result.removed.length;
        needsMaintenance = result.removed.length > 0;
      } catch {
        metrics.retirementFailures = (metrics.retirementFailures ?? 0) + 1;
      }
      metrics.retirementMs = (metrics.retirementMs ?? 0) + performance.now() - started;
    }
    return { ...retained, capture: known.capture };
  } finally {
    await release();
    if (needsMaintenance)
      try {
        await requestMaintenance(root, { currentOutputs: true });
      } catch {
        metrics.retirementFailures = (metrics.retirementFailures ?? 0) + 1;
      }
  }
}
