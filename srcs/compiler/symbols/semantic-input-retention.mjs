/** Explicit index input copies have a separate generation ledger. They are
 * not immortal evidence archives: only head, readers and pending reviews pin
 * physical bytes. Retired manifests retain exact input identities. */
import path from "node:path";
import { randomUUID } from "node:crypto";
import { readFile, readdir, realpath, lstat, mkdir, unlink, statfs } from "node:fs/promises";
import { save, processIdentity, alive } from "../storage/cache/disk-lifecycle.mjs";
import { livePathReferences } from "../storage/cache/disk-retention.mjs";
import { acquireCommandInputLock } from "../command/inputs/command-acquisition-lock.mjs";
import {
  readImmutableCommandManifest,
  readImmutableCommandSummary,
} from "../command/inputs/command-acquisition-record.mjs";
import { pruneCommandInputs, drainRetiredCommandInputs } from "../command/inputs/command-input-snapshot.mjs";

const hex = (value) => /^[a-f0-9]{64}$/u.test(value ?? "");
const snapshotName = /^snapshot-[a-f0-9]{20}-[A-Za-z0-9]+$/u;
async function optional(file) {
  try {
    return await lstat(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
async function scopeFor(root) {
  root = await realpath(root);
  const storage = path.join(root, ".cache/semantic-inputs");
  if (!(await optional(storage))) return { root, storage, missing: true };
  if ((await realpath(storage)) !== storage) throw Error("redirected semantic input storage");
  return { root, storage };
}
function treeForManifest(scope, manifest, identity) {
  if (
    !hex(identity) ||
    typeof manifest !== "string" ||
    path.resolve(manifest) !== manifest ||
    path.dirname(path.dirname(manifest)) !== scope.storage ||
    path.basename(manifest) !== "command-inputs.json" ||
    !snapshotName.test(path.basename(path.dirname(manifest))) ||
    !path.basename(path.dirname(manifest)).startsWith("snapshot-" + identity.slice(0, 20) + "-")
  )
    throw Error("invalid semantic input manifest scope");
  return path.dirname(manifest);
}
function validateOwner(owner) {
  if (
    !owner ||
    !Number.isSafeInteger(owner.pid) ||
    owner.pid < 1 ||
    !/^\d+$/u.test(owner.start ?? "") ||
    typeof owner.host !== "string" ||
    !owner.host
  )
    throw Error("invalid semantic input lease owner");
}
async function exactJson(file) {
  const before = await lstat(file, { bigint: true });
  if (!before.isFile() || before.size > 1024n * 1024n || (await realpath(file)) !== file)
    throw Error("invalid semantic input retention record");
  const value = JSON.parse(await readFile(file));
  const after = await lstat(file, { bigint: true });
  if (
    [before.dev, before.ino, before.size, before.mtimeNs, before.ctimeNs].join(":") !==
    [after.dev, after.ino, after.size, after.mtimeNs, after.ctimeNs].join(":")
  )
    throw Error("semantic input retention record changed during read");
  return value;
}

/** Call under acquisition.lock, before another generation can replace head. */
export async function pinSemanticExecutionInputs(root, capture) {
  const scope = await scopeFor(root);
  const tree = treeForManifest(scope, capture.manifestPath, capture.identity);
  const summary = readImmutableCommandSummary(capture.manifestPath, {
    root: scope.root,
    storage: scope.storage,
  });
  if (summary.identity !== capture.identity) throw Error("semantic execution input identity differs");
  const owner = await processIdentity();
  validateOwner(owner);
  const directory = path.join(scope.storage, "execution-leases");
  await mkdir(directory, { recursive: true });
  if ((await realpath(directory)) !== directory) throw Error("redirected semantic execution leases");
  const file = path.join(directory, randomUUID() + ".json");
  const record = {
    abi: "semantic-input-execution-lease/1",
    origin: scope.root,
    manifest: capture.manifestPath,
    input: capture.identity,
    owner,
  };
  await save(file, record);
  let released = false;
  return {
    file,
    root: tree,
    release: async () => {
      if (released) return;
      const saved = await exactJson(file);
      if (JSON.stringify(saved) !== JSON.stringify(record)) throw Error("semantic execution lease changed");
      await unlink(file);
      released = true;
    },
  };
}

/** End-of-command maintenance is not part of semantic correctness. A normal
 * update releases its own lease and leaves historical generations available
 * for explicit disk-gc. Under actual storage pressure use the existing full
 * pin-aware retirement; never guess which pending reviews can be discarded. */
export async function retireSemanticInputsUnderPressure(
  root,
  cacheRelative,
  { reusedTree = false, pressureFreeBytes = 32 * 2 ** 30 } = {},
  { space = statfs, retire = maintainSemanticInputSnapshots } = {},
) {
  if (!Number.isSafeInteger(pressureFreeBytes) || pressureFreeBytes < 0)
    throw Error("invalid semantic input pressure threshold");
  if (reusedTree) return { abi: "semantic-input-maintenance/1", status: "unchanged-input", removed: [] };
  const info = await space(path.join(root, ".cache/semantic-inputs"));
  const availableBytes = Number(info.bavail) * Number(info.bsize);
  if (!Number.isFinite(availableBytes) || availableBytes < 0)
    throw Error("invalid semantic input storage capacity");
  if (availableBytes >= pressureFreeBytes)
    return {
      abi: "semantic-input-maintenance/1",
      status: "deferred-no-pressure",
      availableBytes,
      pressureFreeBytes,
      removed: [],
      maintenance: "make space ACTION=disk APPLY=1；全盘情况 make space",
    };
  return retire(root, cacheRelative, { apply: true });
}

export async function maintainSemanticInputSnapshots(
  root,
  cacheRelative,
  { apply = false, references = livePathReferences } = {},
) {
  const scope = await scopeFor(root);
  if (scope.missing) return { abi: "semantic-input-retirement/1", status: "not-present", removed: [] };
  const release = await acquireCommandInputLock(path.join(scope.storage, "acquisition.lock"));
  try {
    const headPath = path.join(scope.storage, "head.json");
    if (!(await optional(headPath)))
      return { abi: "semantic-input-retirement/1", status: "retained-no-head", removed: [] };
    const head = await exactJson(headPath);
    if (
      head.schema !== "semantic-input-head/1" ||
      head.origin !== scope.root ||
      !hex(head.identity) ||
      !hex(head.sha256) ||
      typeof head.manifest !== "string" ||
      !/^[^/]+\/command-inputs\.json$/u.test(head.manifest)
    )
      throw Error("invalid semantic input head");
    const manifest = path.join(scope.storage, head.manifest);
    const current = treeForManifest(scope, manifest, head.identity);
    readImmutableCommandManifest(manifest, {
      root: scope.root,
      storage: scope.storage,
      identity: head.identity,
      sha256: head.sha256,
    });
    const protectedRoots = new Set([current]),
      reasons = [{ tree: current, reason: "current-acquisition-head" }],
      expiredLeases = [];
    // Other pin protocols are not silently guessed. Their own retirement
    // machinery can safely resolve them before this storage becomes managed.
    for (const name of ["output-pins", "pending-pins", "release-pins"]) {
      if (
        (
          await readdir(path.join(scope.storage, name)).catch((error) => {
            if (error.code === "ENOENT") return [];
            throw error;
          })
        ).length
      )
        return {
          abi: "semantic-input-retirement/1",
          status: "retained-other-pin-protocol",
          protocol: name,
          removed: [],
        };
    }
    const leaseDir = path.join(scope.storage, "execution-leases");
    if (await optional(leaseDir)) {
      if ((await realpath(leaseDir)) !== leaseDir) throw Error("redirected semantic execution leases");
      for (const name of await readdir(leaseDir)) {
        if (!/^[a-f0-9-]{36}\.json$/u.test(name)) throw Error("unknown semantic execution lease format");
        const file = path.join(leaseDir, name),
          record = await exactJson(file);
        if (record.abi !== "semantic-input-execution-lease/1" || record.origin !== scope.root)
          throw Error("unknown semantic execution lease");
        validateOwner(record.owner);
        const tree = treeForManifest(scope, record.manifest, record.input);
        if (await alive(record.owner)) {
          protectedRoots.add(tree);
          reasons.push({ tree, reason: "active-execution-lease" });
        } else expiredLeases.push(file);
      }
    }
    const cache = path.resolve(scope.root, cacheRelative);
    if (cache === scope.root || !cache.startsWith(scope.root + path.sep))
      throw Error("invalid semantic input cache scope");
    const commands = path.join(cache, "semantic-commands");
    if (await optional(commands)) {
      if ((await realpath(commands)) !== commands) throw Error("redirected semantic command records");
      for (const name of await readdir(commands)) {
        if (!/^[a-f0-9-]{36}\.json$/u.test(name)) throw Error("unknown semantic command record");
        const record = await exactJson(path.join(commands, name));
        // The prebuild entry moved twice. Only translate the exact historical
        // path; the original origin, status and snapshot must still agree.
        const entry =
          record.entry === "site/compiler/symbols-prebuild.mjs"
            ? "srcs/compiler/symbols/acceptance/symbols-prebuild.mjs"
            : typeof record.entry === "string"
              ? record.entry.replace(/^site\/(compiler|scripts)\//u, "srcs/$1/")
              : record.entry;
        if (
          record.schema !== "semantic-command/1" ||
          record.origin !== scope.root ||
          !["prepared", "planned", "collected", "verified", "failed"].includes(record.status) ||
          (record.status === "planned" &&
            (record.operation !== "plan" ||
              record.code !== 0 ||
              entry !== "srcs/compiler/symbols/acceptance/symbols-prebuild.mjs")) ||
          ![
            "srcs/compiler/symbols/acceptance/symbols-prebuild.mjs",
            "srcs/scripts/collect-semantic-candidate.mjs",
            "srcs/scripts/collect-semantic-context.mjs",
            "srcs/compiler/symbols/acceptance/symbols-legacy-migration.mjs",
          ].includes(entry)
        )
          throw Error("unknown semantic command retention format");
        const tree = treeForManifest(scope, record.manifest, record.input);
        if (
          record.status === "prepared" ||
          (entry === "srcs/scripts/collect-semantic-candidate.mjs" && record.status === "collected")
        ) {
          let keep = true;
          if (record.status === "prepared" && record.owner) {
            validateOwner(record.owner);
            keep = await alive(record.owner);
          }
          if (keep) {
            protectedRoots.add(tree);
            reasons.push({
              tree,
              reason:
                record.status === "prepared"
                  ? "active-or-legacy-unowned-command"
                  : "pending-candidate-review",
            });
          }
        }
      }
    }
    // Current/active output producers can explicitly retain an input even if
    // they do not use the semantic command wrapper.
    const artifacts = path.join(scope.root, ".cache/disk-artifacts");
    for (const name of await readdir(artifacts).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    })) {
      const record = await exactJson(path.join(artifacts, name));
      if (record.abi !== "disk-artifact/1" || !Array.isArray(record.dependencies))
        throw Error("unknown artifact retention record");
      if (record.current || (record.state === "running" && (await alive(record.owner)))) {
        for (const candidate of [record.path, ...record.dependencies]) {
          if (typeof candidate !== "string") throw Error("invalid artifact dependency");
          if (!candidate.startsWith(scope.storage + path.sep)) continue;
          const tree = path.join(scope.storage, path.relative(scope.storage, candidate).split(path.sep)[0]);
          if (!snapshotName.test(path.basename(tree))) throw Error("unrecognized artifact input dependency");
          protectedRoots.add(tree);
          reasons.push({ tree, reason: "current-or-active-artifact-dependency" });
        }
      }
    }
    const candidates = [];
    for (const entry of await readdir(scope.storage, { withFileTypes: true })) {
      if (!snapshotName.test(entry.name)) continue;
      const tree = path.join(scope.storage, entry.name);
      if (!entry.isDirectory() || (await realpath(tree)) !== tree)
        throw Error("redirected semantic snapshot tree");
      const summary = readImmutableCommandSummary(path.join(tree, "command-inputs.json"), {
        root: scope.root,
        storage: scope.storage,
      });
      treeForManifest(scope, path.join(tree, "command-inputs.json"), summary.identity);
      candidates.push({ tree, summary });
    }
    for (const ref of await references(
      scope.root,
      candidates.map((candidate) => candidate.tree),
    )) {
      protectedRoots.add(ref.path);
      reasons.push({ tree: ref.path, reason: "live-process-reference", pid: ref.pid });
    }
    for (const tree of protectedRoots) {
      const candidate = candidates.find((value) => value.tree === tree);
      if (!candidate) throw Error("protected semantic input is missing or unproved");
      for (const base of candidate.summary.bases ?? []) {
        if (!candidates.some((value) => value.tree === base))
          throw Error("missing semantic immutable dependency");
        if (!protectedRoots.has(base)) reasons.push({ tree: base, reason: "immutable-dependency-base" });
        protectedRoots.add(base);
      }
    }
    const proposed = candidates
      .filter((candidate) => !protectedRoots.has(candidate.tree))
      .map((candidate) => candidate.tree);
    const result = {
      abi: "semantic-input-retirement/1",
      mode: apply ? "apply" : "preview",
      status: "planned",
      candidates: proposed,
      retained: [...protectedRoots],
      reasons,
      expiredExecutionLeases: expiredLeases.length,
      removed: [],
    };
    if (apply) {
      const before = await statfs(scope.storage);
      const retired = await pruneCommandInputs({
        root: scope.root,
        directory: scope.storage,
        current,
        keep: 1,
        protectedRoots: [...protectedRoots],
      });
      result.removed = retired.removed;
      result.retained = retired.retained;
      result.status = "retired";
      for (const file of expiredLeases) await unlink(file);
      await release();
      result.disposal = await drainRetiredCommandInputs({ root: scope.root, directory: scope.storage });
      const after = await statfs(scope.storage);
      result.observedAvailableDeltaBytes = after.bavail * after.bsize - before.bavail * before.bsize;
    }
    return result;
  } finally {
    await release();
  }
}
