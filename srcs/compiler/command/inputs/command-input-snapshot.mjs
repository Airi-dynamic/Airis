/** A physical, byte-authenticated command input tree. Never a live-file overlay.
 * XFS/Btrfs reflinks are independent CoW files; COPYFILE_FICLONE falls back to
 * ordinary copies. Acquisition is a short interval, not an atomic whole-FS
 * transaction. The manifest records both ends; rendering reads only this tree. */
import path from "node:path";
import { constants, lstatSync, readdirSync, unlinkSync } from "node:fs";
import { availableParallelism } from "node:os";
import { InputWitnessPool } from "./command-input-witness-pool.mjs";
import {
  lstat,
  readdir,
  readFile,
  readlink,
  realpath,
  mkdir,
  mkdtemp,
  copyFile,
  symlink,
  unlink,
  chmod,
  rename,
} from "node:fs/promises";
import { acceptedInputDelta } from "../../storage/dependencies/accepted-input-delta.mjs";
import { digest, keyOf } from "../../storage/content-identity.mjs";
import { atomicWrite } from "../../storage/store.mjs";
import { fileStamp, stableTimestamp } from "../../storage/dependencies/file-stamp.mjs";
import { gzip, gunzip } from "node:zlib";
import { promisify } from "node:util";
import {
  shareableCopiedInputDirectory,
  copiedInputDirectoryAncestors,
  copiedDependencyDirectories,
} from "../host/frozen-dependency-directories.mjs";
import {
  acquisitionManifestMatches,
  readImmutableCommandManifest,
  readImmutableCommandSummary,
} from "./command-acquisition-record.mjs";
import { removePrivateTree } from "../host/private-snapshot-tree.mjs";
import { acquireBuildLock } from "../../../platform/build-lock.mjs";
import { commandInputExclusions, excludedCommandInput, ignoredInputName } from "./command-input-scope.mjs";
import { outputCommandInputPins, releaseCommandInputPins } from "./command-output-input-pins.mjs";
import { pendingCommandInputPins } from "./command-pending-input-pins.mjs";
import { validateRootAcceptances } from "../../symbols/symbols-contract.mjs";
import {
  beginOriginInventory,
  observedOriginInventory,
  watchOriginInventoryPath,
  flushOriginInventoryWatches,
  finishOriginInventory,
} from "./command-origin-inventory.mjs";

const compressManifest = promisify(gzip),
  expandManifest = promisify(gunzip);
// Authentication is reusable only while the complete physical file witness
// matches. Corrupt/replaced archive parts are re-read, never negative-cached.
const verifiedArchiveParts = new Map();
function rememberArchivePart(file, hash, bytes, stamp) {
  verifiedArchiveParts.delete(file);
  verifiedArchiveParts.set(file, { hash, bytes, stamp });
  while (verifiedArchiveParts.size > 256)
    verifiedArchiveParts.delete(verifiedArchiveParts.keys().next().value);
}
/** Historical receipts may still point at plain JSON. New archives use
 * lossless gzip, not a reduced manifest: all input witnesses remain available.
 * expectedDigest, when present in a GC receipt, authenticates the plain bytes. */
export async function readArchivedCommandManifest(file, { expectedDigest } = {}) {
  const stored = await readFile(file);
  const bytes = file.endsWith(".json.gz")
    ? await expandManifest(stored, { maxOutputLength: 128 * 2 ** 20 })
    : stored;
  const storedManifest = JSON.parse(bytes);
  let manifest = storedManifest;
  if (storedManifest.abi === "command-input-snapshot-archive-reference/1") {
    if (
      file.endsWith(".json.gz") ||
      storedManifest.archive !== path.basename(file) + ".gz" ||
      !/^[a-f0-9]{64}$/u.test(storedManifest.manifestDigest ?? "") ||
      (expectedDigest && expectedDigest !== storedManifest.manifestDigest)
    )
      throw Error("invalid archived command manifest reference");
    const recovered = await readArchivedCommandManifest(
      path.join(path.dirname(file), storedManifest.archive),
      { expectedDigest: storedManifest.manifestDigest },
    );
    if (recovered.identity !== storedManifest.identity || recovered.origin !== storedManifest.origin)
      throw Error("archived command manifest reference identity mismatch");
    return recovered;
  }
  if (
    expectedDigest &&
    storedManifest.abi !== "command-input-snapshot-archive/2" &&
    digest(bytes) !== expectedDigest
  )
    throw Error("archived command manifest digest mismatch");
  if (storedManifest.abi === "command-input-snapshot-archive/2") {
    if (
      !Array.isArray(storedManifest.fileParts) ||
      !storedManifest.manifest ||
      "files" in storedManifest.manifest
    )
      throw Error("invalid archived command manifest parts");
    const files = [];
    for (const ref of storedManifest.fileParts) {
      if (
        !/^[a-f0-9]{64}$/u.test(ref.hash ?? "") ||
        !Number.isSafeInteger(ref.bytes) ||
        ref.bytes < 0 ||
        ref.bytes > 16 * 2 ** 20 ||
        !Number.isSafeInteger(ref.count) ||
        ref.count < 1 ||
        ref.count > 2048
      )
        throw Error("invalid archived command manifest part reference");
      const partFile = path.join(path.dirname(file), "parts", ref.hash.slice(0, 2), ref.hash + ".json.gz");
      const plain = await expandManifest(await readFile(partFile), { maxOutputLength: 16 * 2 ** 20 });
      if (plain.length !== ref.bytes || digest(plain) !== ref.hash)
        throw Error("archived command manifest part digest mismatch");
      const part = JSON.parse(plain);
      if (!Array.isArray(part) || part.length !== ref.count)
        throw Error("invalid archived command manifest part");
      files.push(...part);
    }
    manifest = { ...storedManifest.manifest, files };
    // Match the original serialization order as well as values. The files field
    // occupied a specific position in legacy manifests; record that order.
    if (
      !Array.isArray(storedManifest.keys) ||
      storedManifest.keys.length !== Object.keys(manifest).length ||
      new Set(storedManifest.keys).size !== storedManifest.keys.length ||
      storedManifest.keys.some((key) => !Object.hasOwn(manifest, key))
    )
      throw Error("invalid archived command manifest key order");
    manifest = Object.fromEntries(storedManifest.keys.map((key) => [key, manifest[key]]));
  }
  if (
    expectedDigest &&
    digest(Buffer.from(JSON.stringify(manifest) + "\n")) !== expectedDigest &&
    storedManifest.abi === "command-input-snapshot-archive/2"
  )
    throw Error("archived command manifest digest mismatch");
  if (
    manifest.abi !== "command-input-snapshot/1" ||
    typeof manifest.origin !== "string" ||
    !/^[a-f0-9]{64}$/u.test(manifest.identity ?? "") ||
    !Array.isArray(manifest.files)
  )
    throw Error("invalid archived command manifest");
  return manifest;
}

/** Deduplicate complete file-witness tables across archived generations.
 * Pinned dependency records are byte-identical across most Markdown edits.
 * Keep all witnesses, but store those unchanged chunks only once. */
export async function archiveCommandManifest(file, manifest) {
  const plain = Buffer.from(JSON.stringify(manifest) + "\n"),
    manifestDigest = digest(plain),
    fileParts = [];
  let archiveBytes = 0,
    archiveReferencedBytes = 0;
  for (let start = 0; start < manifest.files.length; start += 2048) {
    const entries = manifest.files.slice(start, start + 2048),
      bytes = Buffer.from(JSON.stringify(entries)),
      hash = digest(bytes);
    const partFile = path.join(path.dirname(file), "parts", hash.slice(0, 2), hash + ".json.gz");
    const remembered = verifiedArchiveParts.get(partFile),
      actual = lstatSync(partFile, { bigint: true, throwIfNoEntry: false });
    if (
      remembered?.hash === hash &&
      actual?.isFile() &&
      stableTimestamp(actual) &&
      fileStamp(actual) === remembered.stamp
    ) {
      archiveReferencedBytes += remembered.bytes;
      fileParts.push({ hash, bytes: bytes.length, count: entries.length });
      continue;
    }
    let existing = await readFile(partFile).catch((error) =>
        error.code === "ENOENT" ? null : Promise.reject(error),
      ),
      valid = false;
    if (existing)
      try {
        valid = digest(await expandManifest(existing, { maxOutputLength: 16 * 2 ** 20 })) === hash;
      } catch {}
    if (!valid) {
      existing = await compressManifest(bytes, { level: 1 });
      await atomicWrite(partFile, existing);
      archiveBytes += existing.length;
    }
    const after = lstatSync(partFile, { bigint: true });
    if (valid && actual?.isFile() && fileStamp(actual) === fileStamp(after))
      rememberArchivePart(partFile, hash, existing.length, fileStamp(after));
    archiveReferencedBytes += existing.length;
    fileParts.push({ hash, bytes: bytes.length, count: entries.length });
  }
  const { files, ...metadata } = manifest;
  const header = {
    abi: "command-input-snapshot-archive/2",
    keys: Object.keys(manifest),
    manifest: metadata,
    fileParts,
  };
  const compressed = await compressManifest(Buffer.from(JSON.stringify(header) + "\n"), { level: 1 });
  await atomicWrite(file, compressed);
  archiveBytes += compressed.length;
  archiveReferencedBytes += compressed.length;
  return {
    manifestEncoding: "gzip-parts/2",
    manifestDigest,
    archiveBytes,
    archiveReferencedBytes,
    plainManifestBytes: plain.length,
  };
}

export const COMMAND_INPUT_PATHS = Object.freeze([
  "project.yaml",
  "symbols.lock.json",
  "symbols.acceptance.json",
  "README.md",
  "config",
  "docs",
  "assets",
  "licenses",
  "srcs",
  "make",
  ".codex",
]);
const within = (root, file) => file === root || file.startsWith(root + path.sep);
const ignored = ignoredInputName;

async function pooled(items, count, fn) {
  let at = 0;
  const failures = [];
  await Promise.all(
    Array.from({ length: Math.min(count, items.length) }, async () => {
      for (;;) {
        const index = at++;
        if (index >= items.length) break;
        try {
          await fn(items[index]);
        } catch (e) {
          failures.push(e);
        }
      }
    }),
  );
  if (failures.length) throw new AggregateError(failures, "command input snapshot acquisition failed");
}

// Enumeration walks one directory at a time. Feed writers from different
// parents so inode creation does not serialize the whole pool on one directory.
function interleaveSnapshotCopies(items) {
  const byParent = new Map();
  for (const item of items) {
    const parent = path.posix.dirname(item.name);
    const group = byParent.get(parent);
    if (group) group.push(item);
    else byParent.set(parent, [item]);
  }
  if (byParent.size < 2) return;

  const groups = [...byParent.values()];
  let next = 0;
  for (let offset = 0; groups.length; offset++) {
    let active = 0;
    for (const group of groups) {
      items[next++] = group[offset];
      if (offset + 1 < group.length) groups[active++] = group;
    }
    groups.length = active;
  }
}

export async function acceptanceInputPaths(root, paths) {
  const selected = [...paths];
  const policies = [];
  if (selected.includes("symbols.acceptance.json"))
    policies.push({ path: "symbols.acceptance.json", optional: true });
  if (selected.includes("symbols.lock.json")) {
    let lock;
    try {
      lock = JSON.parse(await readFile(path.join(root, "symbols.lock.json"), "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (lock)
      for (const binding of Object.values(validateRootAcceptances(lock))) policies.push(binding.policy);
  }
  for (const ref of policies) {
    let bytes;
    try {
      bytes = await readFile(path.join(root, ref.path));
    } catch (error) {
      if (error.code === "ENOENT" && ref.optional) continue;
      throw error;
    }
    if (ref.sha256 && digest(bytes) !== ref.sha256)
      throw Error("accepted root policy snapshot digest mismatch");
    selected.push(ref.path);
    const policy = JSON.parse(bytes);
    if (policy.version !== 1 || !Array.isArray(policy.exceptions))
      throw Error("invalid semantic acceptance snapshot policy");
    for (const item of policy.exceptions) {
      const file = item.evidence?.path;
      if (
        typeof file !== "string" ||
        !file.startsWith("reports/") ||
        path.isAbsolute(file) ||
        file.split(/[\\/]/u).some((part) => !part || part === "." || part === "..")
      )
        throw Error("unsafe semantic acceptance snapshot evidence");
      selected.push(file);
    }
  }
  return [...new Set(selected)];
}

// Full verification must read the bytes. Recreating every immutable npm
// directory entry is unnecessary if both trees still match the manifest.
// Any missing, extra, redirected or changed member falls back to independent
// capture. Only copied dependency roots qualify for this optimization.
async function verifyDependencyTree(name, root, owner, children, previous, directoryEntries, report) {
  const prefix = name + "/";
  const target = path.join(owner, name);
  try {
    for (const [directory, entries] of Object.entries(directoryEntries)) {
      if (directory !== name && !directory.startsWith(prefix)) continue;
      const actual = path.join(target, directory.slice(prefix.length));
      if (!lstatSync(actual).isDirectory()) return false;
      const names = readdirSync(actual).sort();
      if (names.length !== entries.length || names.some((entry, index) => entry !== entries[index]))
        return false;
    }
    report({ detail: "逐文件核验冻结依赖", object: name, total: children.length, completed: 0 });
    const files = children.map((item) => previous.get(item.name));
    const pool = new InputWitnessPool(
      { root: owner, manifest: { origin: root, files } },
      { workers: Math.min(6, availableParallelism(), Math.ceil(children.length / 512)) },
    );
    try {
      return await pool.validate({ full: true, report });
    } finally {
      await pool.close();
    }
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EISDIR", "EINVAL", "ELOOP"].includes(error.code)) return false;
    throw error;
  }
}

export async function captureCommandInputs({
  root,
  directory,
  paths = COMMAND_INPUT_PATHS,
  concurrency = 32,
  previousManifest,
  previousRoot,
  verify = "fast",
  excludedPaths = commandInputExclusions(),
  admitWrite,
  beforeCommit,
  onProgress,
  retainOriginInventory = true,
} = {}) {
  const report = (fields) => {
    try {
      onProgress?.(fields);
    } catch {
      /* Observation only. */
    }
  };
  let scanned = 0,
    lastYield = performance.now();
  const inputObservation = { directories: 0, hashes: 0, hashBytes: 0 };
  const acquisitionTimings = {};
  let phaseAt = performance.now();
  report({ detail: "扫描输入", unit: "条目检查", completed: 0, total: null });
  const phase = (name) => {
    const now = performance.now();
    acquisitionTimings[name] = now - phaseAt;
    phaseAt = now;
    report({
      detail:
        {
          enumeration: "核验前代快照",
          predecessorProof: "判定复用范围",
          directoryCreation: "捕获文件快照",
          fileCopies: "校验并提交冻结输入",
        }[name] ?? name,
    });
  };
  root = await realpath(root);
  directory = path.resolve(directory);
  if (!within(root, directory) || directory === root)
    throw Error("snapshot storage must be an explicit child of the command origin");
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 128)
    throw Error("invalid snapshot IO concurrency");
  if (!["fast", "full"].includes(verify)) throw Error("invalid snapshot verification mode");
  excludedPaths = commandInputExclusions({
    site: { cacheDir: Object.fromEntries(excludedPaths.map((name, index) => [index, name])) },
  });
  const requestedAt = new Date().toISOString(),
    entries = [],
    visited = new Set(),
    directories = new Set(),
    directoryStamps = {},
    directoryEntries = {},
    missing = [];
  const selected = [...new Set(await acceptanceInputPaths(root, paths))].sort();
  for (const name of selected)
    if (
      typeof name !== "string" ||
      !name ||
      path.isAbsolute(name) ||
      name.split(/[\\/]/u).some((p) => !p || p === "." || p === "..") ||
      within(path.join(root, name), directory)
    )
      throw Error("unsafe/recursive command input path");
  const originInventory = retainOriginInventory
    ? beginOriginInventory({ root, selected, excludedPaths, verify })
    : null;
  const inventory = observedOriginInventory(originInventory),
    deltaEntries = inventory?.entries;
  let acceptedCapture;
  try {
    // Enumerate once. Newly created files belong to the next command, never a
    // late commit-time rescan. Actual file contents are read during acquisition.
    async function visit(file, name) {
      if (excludedCommandInput(name, excludedPaths)) return;
      // A declared file may also be inside a selected directory. Capture one
      // witness and schedule one copy: two clones of a read-only predecessor race
      // to truncate the same destination, and duplicate rows corrupt work/deltas.
      if (visited.has(name)) return;
      // Metadata calls are deliberately synchronous: issuing 60k individual
      // thread-pool Promises costs far more than the warm filesystem traversal.
      const info = lstatSync(file, { bigint: true });
      watchOriginInventoryPath(originInventory, file, info);
      visited.add(name);
      if (++scanned % 256 === 0) report({ completed: scanned, object: name });
      if (onProgress && performance.now() - lastYield >= 50) {
        await new Promise(setImmediate);
        lastYield = performance.now();
      }
      if (info.isDirectory()) {
        directories.add(name);
        directoryStamps[name] = fileStamp(info);
        // Filtered membership witnesses ignore auxiliary test creation/deletion as
        // well as generated cache churn. Real new runtime children still invalidate.
        const names = readdirSync(file)
          .sort()
          .filter((child) => !ignored(child) && !excludedCommandInput(name + "/" + child, excludedPaths));
        directoryEntries[name] = names;
        for (const child of names) {
          const next = name + "/" + child;
          await visit(path.join(file, child), next);
        }
      } else if (info.isFile())
        recordEntry({ name, source: file, mode: Number(info.mode) & 0o777, stamp: fileStamp(info) });
      else if (info.isSymbolicLink()) {
        const target = await realpath(file);
        if (excludedCommandInput(path.relative(root, target).split(path.sep).join("/"), excludedPaths))
          throw Error("command input symlink points into generated cache: " + name);
        if (!within(root, target) || !selected.some((input) => within(path.join(root, input), target)))
          throw Error("command input symlink escapes frozen inputs: " + name);
        // A link to its containing directory is legal (e.g. node_modules -> .).
        // path.relative returns an empty string here, which symlink() rejects.
        // Keep it internal to the frozen tree instead of retaining an origin path.
        recordEntry({ name, source: file, link: path.relative(path.dirname(file), target) || "." });
      } else throw Error("unsupported command input: " + name);
    }
    const recordEntry = (item) => (deltaEntries ? deltaEntries.set(item.name, item) : entries.push(item));
    if (inventory) {
      for (const name of inventory.directories) directories.add(name);
      Object.assign(directoryStamps, inventory.directoryStamps);
      Object.assign(directoryEntries, inventory.directoryEntries);
      const absent = new Set(inventory.missing);
      const remove = (name) => {
        if (directories.has(name))
          for (const child of directoryEntries[name] ?? []) remove(name + "/" + child);
        directories.delete(name);
        delete directoryStamps[name];
        delete directoryEntries[name];
        deltaEntries.delete(name);
      };
      const refresh = async (name) => {
        if (visited.has(name) || excludedCommandInput(name, excludedPaths)) return;
        const file = path.join(root, name),
          info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
        if (!info) {
          remove(name);
          if (selected.includes(name)) absent.add(name);
          return;
        }
        absent.delete(name);
        if (
          info.isDirectory() &&
          directories.has(name) &&
          directoryStamps[name].startsWith(`${info.dev}:${info.ino}:`)
        ) {
          visited.add(name);
          watchOriginInventoryPath(originInventory, file, info);
          directoryStamps[name] = fileStamp(info);
          const names = readdirSync(file)
            .sort()
            .filter((child) => !ignored(child) && !excludedCommandInput(name + "/" + child, excludedPaths));
          const before = new Set(directoryEntries[name]),
            after = new Set(names);
          directoryEntries[name] = names;
          for (const child of before) if (!after.has(child)) remove(name + "/" + child);
          for (const child of names)
            if (!before.has(child)) await visit(path.join(file, child), name + "/" + child);
        } else {
          remove(name);
          try {
            await visit(file, name);
          } catch (error) {
            if (selected.includes(name) && error.code === "ENOENT" && error.path === file) absent.add(name);
            else throw error;
          }
        }
      };
      const dirty = new Set(inventory.changed);
      for (const name of inventory.changed) {
        const parent = path.posix.dirname(name);
        if (directories.has(parent)) dirty.add(parent);
      }
      for (const name of [...dirty].sort((a, b) => a.length - b.length || a.localeCompare(b))) {
        if (selected.some((base) => name === base || name.startsWith(base + "/"))) await refresh(name);
        else for (const base of selected) if (base.startsWith(name + "/")) await refresh(base);
      }
      entries.push(...deltaEntries.values());
      missing.push(...selected.filter((name) => absent.has(name)));
      inputObservation.originInventory = {
        reused: true,
        changedPaths: inventory.changed.length,
        examined: visited.size,
        files: entries.length,
        verifiedFiles: inventory.verifiedFiles,
        verifiedDirectories: inventory.verifiedDirectories,
      };
    } else
      for (const name of selected)
        try {
          await visit(path.join(root, name), name);
        } catch (e) {
          if (e.code === "ENOENT" && e.path === path.join(root, name)) missing.push(name);
          else throw e;
        }
    flushOriginInventoryWatches(originInventory);
    report({ completed: scanned });
    phase("enumeration");
    report({ completed: 0, total: entries.length, unit: "文件" });
    await mkdir(directory, { recursive: true });
    let previousBase;
    if (previousRoot && previousManifest?.origin === root) {
      const actual = await realpath(previousRoot),
        storage = await realpath(directory);
      if (
        path.dirname(actual) !== storage ||
        !path.basename(actual).startsWith("snapshot-" + previousManifest.identity?.slice(0, 20) + "-")
      )
        throw Error("previous snapshot is outside owned capture storage");
      if (!acquisitionManifestMatches(previousManifest, path.join(actual, "command-inputs.json"))) {
        const proof = JSON.parse(await readFile(path.join(actual, "command-inputs.json"), "utf8"));
        if (
          proof.abi !== "command-input-snapshot/1" ||
          JSON.stringify(proof) !== JSON.stringify(previousManifest)
        )
          throw Error("previous snapshot proof does not match");
      }
      previousBase = actual;
    }
    const previous = new Map(
      previousManifest?.origin === root ? (previousManifest.files ?? []).map((f) => [f.name, f]) : [],
    );
    phase("predecessorProof");
    const cachedStamp = (file, stable = false) => {
      try {
        const s = lstatSync(file, { bigint: true });
        return s.isFile() && (!stable || stableTimestamp(s)) ? fileStamp(s) : null;
      } catch (e) {
        if (["ENOENT", "ENOTDIR"].includes(e.code)) return null;
        throw e;
      }
    };
    // Reuse the physical frozen generation, not a fresh 60k-file tree. The
    // witness includes ctime/inode/size/mtime, so deletion, replacement and
    // same-size writes invalidate it. A full audit still rehashes every object.
    // Legacy manifests have no cachedStamp and establish it on their next build.
    if (
      verify === "fast" &&
      previousBase &&
      previous.size === entries.length &&
      JSON.stringify(excludedPaths) === JSON.stringify(previousManifest.excludedPaths) &&
      JSON.stringify(selected) === JSON.stringify(previousManifest.selected) &&
      JSON.stringify(missing) === JSON.stringify(previousManifest.missing) &&
      entries.every((item) => {
        const known = previous.get(item.name);
        if (!known) return false;
        if (item.link !== undefined) return known.link === item.link;
        return known.stable && known.stamp === item.stamp && known.mode === item.mode && known.cachedStamp;
      })
    ) {
      // Symbolic links have no content stamp; authenticate their spelling too.
      let linksMatch = true;
      for (const item of entries)
        if (item.link !== undefined) {
          const value = await readlink(path.join(previousBase, item.name)).catch((e) =>
            ["ENOENT", "EINVAL", "ENOTDIR"].includes(e.code) ? null : Promise.reject(e),
          );
          if (value !== item.link) {
            linksMatch = false;
            break;
          }
        }
      if (linksMatch) {
        phase("wholeTreeWitness");
        acceptedCapture = {
          root: previousBase,
          origin: root,
          identity: previousManifest.identity,
          manifest: {
            ...previousManifest,
            files: previousManifest.files,
            directoryStamps,
            directoryEntries,
            excludedPaths,
          },
          manifestPath: path.join(previousBase, "command-inputs.json"),
          requestedAt,
          acquisitionMs: Date.now() - Date.parse(requestedAt),
          acquisitionTimings,
          inputObservation,
          reusedTree: true,
        };
        return acceptedCapture;
      }
    }
    phase("wholeTreeWitness");
    const staging = await mkdtemp(path.join(directory, "capture-"));
    let committed = false;
    try {
      // Share unchanged, compiler-owned immutable subtrees. In particular one
      // Markdown edit must not create 55k new node_modules directory entries.
      // Cross-subtree authored links are excluded so they still target this
      // generation's bytes. Ancestor snapshots stay pinned by explicit refs.
      const shared = [],
        sharedTargets = new Map(),
        owners = new Map(),
        bases = new Set();
      // Index candidate membership once instead of scanning all 60k entries for
      // every source directory. Only eligible ancestors receive a group; opaque
      // dependency trees do not multiply their records over every package folder.
      const groups = new Map(),
        oldCounts = new Map();
      const eligibleAncestors = (name) =>
        copiedInputDirectoryAncestors(name).filter((parent) => directories.has(parent));
      if (previousBase) {
        for (const item of entries)
          for (const parent of eligibleAncestors(item.name)) {
            if (!groups.has(parent)) groups.set(parent, []);
            groups.get(parent).push(item);
          }
        for (const name of previous.keys())
          for (const parent of eligibleAncestors(name))
            oldCounts.set(parent, (oldCounts.get(parent) ?? 0) + 1);
      }
      if (previousBase)
        for (const name of [...directories].sort((a, b) => a.length - b.length)) {
          // Reuse verified immutable copies for unchanged source collections as well
          // as opaque dependencies. Changed collections, authored cross-subtree links
          // and arbitrary configuration/code directories still get independent copies.
          if (!shareableCopiedInputDirectory(name)) continue;
          if (verify === "full" && !copiedDependencyDirectories.includes(name)) continue;
          if (shared.some((base) => name === base || name.startsWith(base + "/"))) continue;
          // Do not hide a predecessor's nested directory leases inside a new coarse
          // lease. Keep those explicit, flat references in this manifest instead.
          // Scanners can then validate every encountered link without an owner chain.
          if (previousManifest.sharedDirectories?.some((base) => base.startsWith(name + "/"))) continue;
          const children = groups.get(name) ?? [];
          if (!children.length) continue;
          if (children.length !== oldCounts.get(name)) continue;
          if (
            children.every((item) => {
              const known = previous.get(item.name);
              if (!known) return false;
              if (item.link !== undefined)
                return (
                  known.link === item.link &&
                  within(path.join(root, name), path.resolve(path.dirname(item.source), item.link))
                );
              return (
                known.stable && known.stamp === item.stamp && known.mode === item.mode && known.cachedStamp
              );
            })
          ) {
            const target = await realpath(path.join(previousBase, name));
            const owner = target.slice(0, -name.length - 1);
            if (
              path.dirname(owner) !== directory ||
              !/^snapshot-[a-f0-9]{20}-[A-Za-z0-9]+$/u.test(path.basename(owner))
            )
              throw Error("shared input is outside owned snapshot storage");
            if (
              verify === "full" &&
              !(await verifyDependencyTree(name, root, owner, children, previous, directoryEntries, report))
            )
              continue;
            shared.push(name);
            sharedTargets.set(name, target);
            owners.set(name, owner);
          }
        }
      // A lease retains its owner's *whole* generation, including the owner's
      // other leases. One tiny edited document must not add a predecessor to
      // that chain on every edit. When we materialize a dependency, copy the
      // cheaper families too unless their owner is already needed. New owners
      // can then only depend on strictly earlier families. Existing leases
      // are never retargeted or removed from committed snapshots.
      if (shared.length) {
        for (const name of copiedDependencyDirectories) {
          if (!groups.has(name)) continue;
          if (!owners.has(name)) break;
          bases.add(owners.get(name));
        }
        for (let i = shared.length - 1; i >= 0; i--) {
          const name = shared[i];
          if (bases.has(owners.get(name))) continue;
          sharedTargets.delete(name);
          shared.splice(i, 1);
        }
      }
      phase("subtreeWitness");
      // Explicit evidence/file selections need not enumerate their ancestors.
      // Build every destination parent once before any parallel file writer.
      const parents = new Set(entries.map((item) => path.posix.dirname(item.name))),
        inputLinks = new Set(entries.filter((item) => item.link !== undefined).map((item) => item.name));
      const aliasedParents = [...parents].some((parent) => {
        for (let name = parent; name !== "."; name = path.posix.dirname(name))
          if (inputLinks.has(name)) return true;
        return false;
      });
      // An explicit leaf under an authored directory link may alias another
      // destination physically. Keep the original per-file preparation/cleanup
      // for that uncommon input shape, rather than pre-creating the link as a dir.
      const destinationDirectories = new Set(directories);
      if (!aliasedParents)
        for (const parent of parents) if (parent !== ".") destinationDirectories.add(parent);
      const privateDirectories = [...destinationDirectories].filter(
        (name) => !shared.some((base) => name === base || name.startsWith(base + "/")),
      );
      await pooled(privateDirectories, concurrency, (name) =>
        mkdir(path.join(staging, name), { recursive: true }),
      );
      // Create leases after mkdir drains, so no directory writer can follow
      // a new link into an earlier immutable snapshot.
      await pooled(shared, concurrency, async (name) => {
        const target = path.join(staging, name);
        await mkdir(path.dirname(target), { recursive: true });
        await symlink(sharedTargets.get(name), target, "dir");
      });
      phase("directoryCreation");
      const files = [];
      let cached = 0;
      const recordFile = (record, publishProgress = true) => {
        files.push(record);
        if (record.reusedBody) cached++;
        if (publishProgress && files.length % 256 === 0)
          report({ completed: files.length, cached, object: record.name });
      };
      // Warm, authenticated predecessor copies are small local syscalls. Avoid
      // thousands of thread-pool round trips for a one-file edit. Copies remain
      // independent (never hardlinks); changed/uncertain inputs use the full path.
      const remaining = [],
        fastCopies = new Map();
      for (const item of entries) {
        if (shared.some((base) => item.name.startsWith(base + "/"))) {
          const known = previous.get(item.name);
          recordFile(
            Object.isFrozen(known) && known.reused && known.reusedBody
              ? known
              : { ...known, reused: true, reusedBody: true },
            false,
          );
          continue;
        }
        const known = previous.get(item.name);
        if (
          verify === "fast" &&
          previousBase &&
          item.link === undefined &&
          known?.stable &&
          known.stamp === item.stamp &&
          known.mode === item.mode &&
          known.cachedStamp
        ) {
          const candidate = path.join(previousBase, item.name);
          fastCopies.set(item.name, { candidate, known });
        }
        remaining.push(item);
      }
      report({ completed: files.length, cached, object: files.at(-1)?.name });
      if (!aliasedParents && remaining.length > concurrency) interleaveSnapshotCopies(remaining);
      await pooled(remaining, concurrency, async (item) => {
        const fast = fastCopies.get(item.name),
          dest = path.join(staging, item.name);
        if (fast) {
          const { candidate, known } = fast;
          // The data copy can wait for storage; keep that IO bounded and parallel,
          // while cheap warm metadata checks avoid separate Promise round trips.
          let copiedSuccessfully = false;
          try {
            await admitWrite?.(known.bytes);
            await copyFile(candidate, dest, constants.COPYFILE_FICLONE);
            copiedSuccessfully = true;
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
          if (copiedSuccessfully) {
            const after = lstatSync(item.source, { bigint: true, throwIfNoEntry: false }),
              copied = lstatSync(dest, { bigint: true });
            if (
              after?.isFile() &&
              fileStamp(after) === item.stamp &&
              (Number(after.mode) & 0o777) === item.mode &&
              copied.isFile() &&
              (Number(copied.mode) & 0o777) === (item.mode & ~0o222)
            ) {
              recordFile({
                ...known,
                cachedStamp: fileStamp(copied),
                reused: true,
                reusedBody: true,
                cloned: true,
                corruptCache: false,
              });
              return;
            }
            unlinkSync(dest);
          }
        }
        if (shared.some((base) => item.name.startsWith(base + "/"))) {
          recordFile({ ...previous.get(item.name), reused: true, reusedBody: true });
          return;
        }
        if (aliasedParents) await mkdir(path.dirname(dest), { recursive: true });
        if (item.link !== undefined) {
          await symlink(item.link, dest);
          recordFile({ name: item.name, link: item.link });
          return;
        }
        let record;
        for (let attempt = 0; attempt < 3; attempt++) {
          const before = await lstat(item.source, { bigint: true });
          if (!before.isFile()) throw Error("input replaced during snapshot acquisition: " + item.name);
          const stamp = fileStamp(before),
            known = previous.get(item.name);
          // Independent CoW copies avoid the ctime changes caused by hardlink GC.
          // Those changes otherwise invalidate all hash-only compiler witnesses and
          // make a tiny edit reread a GiB. The fallback is a normal independent copy.
          // This private staging tree starts empty and visited deduplicates each
          // lexical destination. Invalid completed fast copies remove their file;
          // retain cleanup for source retries and possible authored-link aliases.
          if (attempt > 0 || aliasedParents)
            await unlink(dest).catch((e) => (e.code === "ENOENT" ? undefined : Promise.reject(e)));
          const reused = Boolean(known?.stable && known.stamp === stamp && known.mode === item.mode);
          let cloned = false,
            verifiedHash,
            corruptCache = false;
          if (reused && previousBase) {
            const candidate = path.join(previousBase, item.name),
              cached = await lstat(candidate).catch((e) => (e.code === "ENOENT" ? null : Promise.reject(e)));
            if (
              cached?.isFile() &&
              (Number(cached.mode) & 0o777) === (item.mode & ~0o222) &&
              Number(cached.size) === Number(before.size) &&
              (await realpath(candidate)) === candidate
            ) {
              // Authenticate the immutable predecessor, then clone its bytes without
              // changing the predecessor's inode or its stat witness.
              const trusted = verify === "fast" && known.cachedStamp;
              await admitWrite?.(Number(before.size));
              await copyFile(candidate, dest, constants.COPYFILE_FICLONE);
              verifiedHash = trusted ? known.hash : digest(await readFile(dest));
              if (verifiedHash === known.hash) cloned = true;
              else {
                corruptCache = true;
                await unlink(dest);
              }
            } else if (cached) corruptCache = true;
          }
          if (!cloned) {
            await admitWrite?.(Number(before.size));
            await copyFile(item.source, dest, constants.COPYFILE_FICLONE);
          }
          const after = await lstat(item.source, { bigint: true });
          if (stamp !== fileStamp(after)) {
            if (attempt === 2)
              throw Error("input remains unstable during snapshot acquisition: " + item.name);
            continue;
          }
          const hash = cloned
            ? verifiedHash
            : verify === "fast" && reused && !corruptCache
              ? known.hash
              : digest(await readFile(dest));
          await chmod(dest, item.mode & ~0o222);
          record = {
            name: item.name,
            hash,
            bytes: Number(before.size),
            mode: item.mode,
            stamp,
            stable: stableTimestamp(before),
            cachedStamp: cachedStamp(dest),
            reused: reused && !corruptCache,
            reusedBody: cloned,
            cloned,
            corruptCache,
          };
          break;
        }
        if (!record) throw Error("snapshot input not captured: " + item.name);
        recordFile(record);
      });
      report({ completed: files.length, cached, object: files.at(-1)?.name });
      phase("fileCopies");
      let commitAt = performance.now();
      const commitDetail = (name) => {
        const now = performance.now();
        acquisitionTimings["commit." + name] = now - commitAt;
        commitAt = now;
      };
      files.sort((a, b) => a.name.localeCompare(b.name));
      commitDetail("sort");
      const identity = keyOf(
        "command-input-snapshot/1",
        root,
        files.map((f) => (f.link !== undefined ? [f.name, "link", f.link] : [f.name, f.hash, f.mode])),
        missing,
      );
      commitDetail("identity");
      const manifest = {
        abi: "command-input-snapshot/1",
        origin: root,
        requestedAt,
        acquiredAt: new Date().toISOString(),
        identity,
        selected,
        missing,
        directoryStamps,
        directoryEntries,
        excludedPaths,
        files,
        sharedDirectories: shared,
        bases: [...bases],
        bytes: files.reduce((n, f) => n + (f.bytes ?? 0), 0),
        reusedFiles: files.filter((f) => f.reused).length,
        linkedFiles: 0,
        clonedFiles: files.filter((f) => f.cloned).length,
        corruptCacheFiles: files.filter((f) => f.corruptCache).length,
        boundary:
          "Independent CoW/fallback copies and explicitly pinned immutable dependency directory generations. Files are never hardlinked. Metadata witnesses reuse authenticated bytes; full verification rehashes. No live-file overlays. Acquisition interval is not an atomic filesystem transaction.",
      };
      commitDetail("summary");
      manifest.inputDelta = acceptedInputDelta(previousManifest, manifest);
      commitDetail("inputDelta");
      const manifestBytes = Buffer.from(JSON.stringify(manifest) + "\n"),
        manifestFileDigest = digest(manifestBytes);
      commitDetail("serialization");
      await admitWrite?.(manifestBytes.length);
      await atomicWrite(path.join(staging, "command-inputs.json"), manifestBytes);
      commitDetail("write");
      // Keep a unique physical tree even for identical inputs: no unverified
      // mutable existing cache tree is ever substituted for this fresh capture.
      const frozen = path.join(
        directory,
        "snapshot-" + identity.slice(0, 20) + "-" + path.basename(staging).slice(8),
      );
      // All file writes have drained. Seal the private tree before a reader
      // or pruner can discover it under the snapshot name.
      await pooled(privateDirectories, concurrency, (name) => chmod(path.join(staging, name), 0o555));
      await chmod(path.join(staging, "command-inputs.json"), 0o444);
      await beforeCommit?.();
      await rename(staging, frozen);
      committed = true;
      commitDetail("freeze");
      phase("commit");
      acceptedCapture = {
        root: frozen,
        origin: root,
        identity,
        manifest,
        manifestPath: path.join(frozen, "command-inputs.json"),
        manifestFileDigest,
        acquisitionMs: Date.parse(manifest.acquiredAt) - Date.parse(requestedAt),
        acquisitionTimings,
        inputObservation,
      };
      return acceptedCapture;
    } finally {
      if (!committed) await removePrivateTree(staging);
    }
  } finally {
    const inventoryStarted = performance.now();
    const inventoryState = finishOriginInventory(originInventory, acceptedCapture);
    acquisitionTimings.originInventory = performance.now() - inventoryStarted;
    if (inventoryState) inputObservation.originInventoryState = inventoryState;
  }
}

/** Only private compiler-created copied trees are disposable. Keep evidence
 * manifests separately; never follow links into caches, Git or origin files. */
export async function pruneCommandInputs({ root, directory, current, keep = 2, protectedRoots = [] } = {}) {
  root = await realpath(root);
  directory = await realpath(directory);
  current = await realpath(current);
  if (
    !within(root, directory) ||
    directory === root ||
    !within(directory, current) ||
    !Number.isInteger(keep) ||
    keep < 1
  )
    throw Error("unsafe snapshot pruning scope");
  protectedRoots = [
    ...protectedRoots,
    ...(await outputCommandInputPins({ root, directory })),
    ...(await pendingCommandInputPins({ root, directory })),
    ...(await releaseCommandInputPins({ root, directory })),
  ];
  const candidates = [],
    retainedForeign = [];
  for (const e of await readdir(directory, { withFileTypes: true })) {
    if (!e.isDirectory() || !/^snapshot-[a-f0-9]{20}-[A-Za-z0-9]+$/u.test(e.name)) continue;
    const dir = path.join(directory, e.name);
    let m;
    try {
      m = readImmutableCommandSummary(path.join(dir, "command-inputs.json"), { root, storage: directory });
    } catch (error) {
      if (!error.foreignSnapshotOrigin) throw error;
      retainedForeign.push({ tree: dir, origin: error.foreignSnapshotOrigin });
      continue;
    }
    if (
      m.abi !== "command-input-snapshot/1" ||
      m.origin !== root ||
      !e.name.startsWith("snapshot-" + m.identity?.slice(0, 20) + "-") ||
      !Number.isFinite(Date.parse(m.acquiredAt))
    )
      throw Error("unproved snapshot tree; not pruning " + dir);
    candidates.push({ dir, m });
  }
  candidates.sort((a, b) => Date.parse(b.m.acquiredAt) - Date.parse(a.m.acquiredAt));
  const retained = new Set([current]),
    removed = [];
  for (const dir of protectedRoots) {
    const physical = await realpath(dir);
    if (!candidates.some((c) => c.dir === physical))
      throw Error("protected snapshot is not a proved owned tree");
    retained.add(physical);
  }
  for (const c of candidates) if (retained.size < keep) retained.add(c.dir);
  // A shared subtree is an explicit immutable dependency, never a live origin
  // overlay. Preserve its owners transitively before considering deletion.
  for (const directory of retained) {
    const owner = candidates.find((c) => c.dir === directory);
    if (!owner) continue;
    for (const base of owner.m.bases ?? []) {
      if (!candidates.some((c) => c.dir === base)) throw Error("missing pinned immutable snapshot");
      retained.add(base);
    }
  }
  for (const { dir, m } of candidates)
    if (!retained.has(dir)) {
      const evidence = path.join(directory, "manifests", path.basename(dir) + ".json.gz");
      const complete = readImmutableCommandManifest(path.join(dir, "command-inputs.json"), {
        root,
        storage: directory,
        identity: m.identity,
      });
      if (complete.acquiredAt !== m.acquiredAt || keyOf(complete.bases ?? []) !== keyOf(m.bases ?? []))
        throw Error("snapshot ownership changed before retirement");
      const archive = await archiveCommandManifest(evidence, complete);
      const retired = path.join(directory, "capture-retired-" + path.basename(dir));
      await rename(dir, retired);
      removed.push({ tree: dir, retired, manifest: evidence, ...archive, bytes: complete.bytes });
    }
  return {
    removed,
    retained: [...retained],
    retainedForeign,
    boundary:
      "Generated copied input trees were retired from the visible snapshot namespace. Their private bytes await bounded maintenance; origin and shared caches are untouched. Manifests remain, not recoverable copied bytes.",
  };
}

/** The retired directory is the durable work record. Hold only a cleanup lock,
 * never command.lock: a new acquisition does not depend on unlink throughput.
 * Archives survive a partially deleted tree and prove recovery ownership. */
export async function drainRetiredCommandInputs({ root, directory } = {}) {
  root = await realpath(root);
  try {
    directory = await realpath(directory);
  } catch (error) {
    if (error.code === "ENOENT") return { removed: [], deferred: [] };
    throw error;
  }
  if (!within(root, directory) || directory === root) throw Error("unsafe snapshot retirement scope");
  const removed = [],
    deferred = [];
  let release;
  try {
    release = await acquireBuildLock(path.join(directory, "retired-cleanup.lock"));
  } catch (error) {
    if (error.code === "BUILD_LOCK_HELD")
      return {
        removed,
        deferred: [{ path: directory, code: error.code, reason: "retired snapshot cleanup active" }],
      };
    throw error;
  }
  try {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!/^capture-retired-snapshot-[a-f0-9]{20}-[A-Za-z0-9]+$/u.test(entry.name)) continue;
      const retired = path.join(directory, entry.name);
      try {
        if (!entry.isDirectory()) throw Error("redirected retired snapshot tree");
        const name = entry.name.slice("capture-retired-".length);
        const manifest = await readArchivedCommandManifest(
          path.join(directory, "manifests", name + ".json.gz"),
        );
        if (
          manifest.abi !== "command-input-snapshot/1" ||
          manifest.origin !== root ||
          !name.startsWith("snapshot-" + manifest.identity?.slice(0, 20) + "-")
        )
          throw Error("unproved retired snapshot ownership");
        await removePrivateTree(retired);
        removed.push(retired);
      } catch (error) {
        deferred.push({
          path: retired,
          code: error.code ?? "INPUT_RETIREMENT_FAILED",
          reason: error.message,
        });
      }
    }
  } finally {
    await release();
  }
  return { removed, deferred };
}
