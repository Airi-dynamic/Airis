/** Evict renderer CAS only while owning its real output and namespace locks. */
import path from "node:path";
import { readFile, readdir, lstat, realpath } from "node:fs/promises";
import { digest } from "../content-identity.mjs";
import { fileStamp } from "../dependencies/file-stamp.mjs";
import { acquireBuildLock, commandOutputLockName } from "../../../platform/build-lock.mjs";
import { acquireMaintenance } from "./disk-lifecycle.mjs";
import { outputInputRegistrations } from "../../command/inputs/command-output-input-pins.mjs";
const held = new WeakMap();
async function releaseOwned(record) {
  const current = await lstat(record.file, { bigint: true }).catch((e) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  if (current?.isFile() && fileStamp(current) === record.stamp) await record.release();
}

export async function outputCacheLocks(cacheRoot) {
  const result = new Map();
  for (const name of await readdir(cacheRoot).catch((e) => {
    if (e.code === "ENOENT") return [];
    throw e;
  })) {
    const hashed = /^command-output-sha256-([a-f0-9]{64})\.lock$/u.exec(name);
    if (hashed) {
      result.set(hashed[1].slice(0, 16), path.join(cacheRoot, name));
      continue;
    }
    const match = /^command-output-([A-Za-z0-9_-]+)\.lock$/u.exec(name);
    if (!match) continue;
    const bytes = Buffer.from(match[1], "base64url"),
      output = bytes.toString("utf8");
    if (
      bytes.toString("base64url") !== match[1] ||
      !Buffer.from(output).equals(bytes) ||
      !path.isAbsolute(output) ||
      path.resolve(output) !== output
    )
      throw Error("cannot authenticate custom output lock identity");
    result.set(digest(output).slice(0, 16), path.join(cacheRoot, name));
  }
  return result;
}
export async function validEvictionLease(token, namespace) {
  const record = held.get(token)?.get(namespace);
  if (!record) return false;
  for (const [file, stamp] of record) {
    const current = await lstat(file, { bigint: true }).catch((e) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    if (!current?.isFile() || fileStamp(current) !== stamp || (await realpath(file)) !== file) return false;
  }
  return true;
}
export async function sharedControlNamespace(directory) {
  for (const name of ["state.json", "cli-state.json"]) {
    const bytes = await readFile(path.join(directory, name)).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (bytes) {
      const state = JSON.parse(bytes);
      if (state.artifactRoot === path.join(path.dirname(directory), "shared")) {
        const output = state.outputRoot ?? state.commandInputs?.output;
        if (typeof output !== "string" || path.resolve(output) !== output)
          throw Error("unmapped shared output control");
        // Copied historical receipts can retain shared objects without owning
        // the output lock encoded by this namespace.
        if (digest(output).slice(0, 16) !== path.basename(directory)) {
          if (state.audience !== "local" || state.commandInputs?.output !== output)
            throw Error("unmapped shared output control");
          return null;
        }
        return output;
      }
    }
  }
  return false;
}

export async function planCacheEviction({
  root,
  cacheRoot,
  protectedDirs = [],
  apply = false,
  sharedOnly = false,
}) {
  root = await realpath(root);
  cacheRoot = await realpath(cacheRoot);
  if (!cacheRoot.startsWith(root + path.sep)) throw Error("cache eviction storage escapes project");
  const protectedSet = new Set(protectedDirs),
    outputs = new Map(),
    reasons = [],
    releases = [],
    maintenanceReleases = [],
    token = {};
  const inputDirectory = path.join(root, ".cache/command-inputs");
  if (
    !sharedOnly &&
    (await lstat(inputDirectory).catch((e) => {
      if (e.code === "ENOENT") return null;
      throw e;
    }))
  )
    for (const pin of await outputInputRegistrations({ root, directory: inputDirectory }))
      outputs.set(digest(pin.output).slice(0, 16), pin.output);
  const observed = sharedOnly ? null : await outputCacheLocks(cacheRoot),
    records = new Map();
  held.set(token, records);
  try {
    for (const entry of await readdir(path.join(cacheRoot, "compiler"), { withFileTypes: true }).catch(
      (e) => {
        if (e.code === "ENOENT") return [];
        throw e;
      },
    )) {
      const ns = entry.name;
      if (sharedOnly && ns !== "shared") continue;
      if (entry.isDirectory() && ns === "shared" && !protectedSet.has(ns)) {
        if (!apply) {
          protectedSet.add(ns);
          reasons.push({ namespace: ns, reason: "exclusive-maintenance-required" });
          continue;
        }
        let releaseMaintenance, owned;
        try {
          const directory = path.join(cacheRoot, "compiler", ns);
          releaseMaintenance = await acquireMaintenance(directory, { cooperative: true });
          // Normal publication owns this gate. Shared readers protect builds and
          // demand servers; this also serializes stamp begin/commit and transport.
          const file = path.join(cacheRoot, "build.lock");
          const prior = await readFile(file, "utf8")
            .then(JSON.parse)
            .catch((error) => {
              if (error.code === "ENOENT") return null;
              throw error;
            });
          // cache-gc-cli already owns the project gate. Borrow that exact inode;
          // the outer owner remains responsible for release, and eviction rechecks
          // the witness before touching any object.
          const borrowed = prior?.pid === process.pid && typeof prior.nonce === "string";
          const release = borrowed ? null : await acquireBuildLock(file);
          owned = { file, release, stamp: fileStamp(await lstat(file, { bigint: true })) };
          const owner = path.join(directory, "disk-maintenance", "owner.json");
          records.set(ns, [
            [file, owned.stamp],
            [owner, fileStamp(await lstat(owner, { bigint: true }))],
          ]);
          if (release) releases.push(owned);
          maintenanceReleases.push(releaseMaintenance);
          token.checkpoint = releaseMaintenance.checkpoint;
        } catch (error) {
          if (owned?.release) await releaseOwned(owned);
          if (releaseMaintenance) await releaseMaintenance();
          protectedSet.add(ns);
          reasons.push({ namespace: ns, reason: "lease-unavailable", detail: error.message });
        }
        continue;
      }
      if (!entry.isDirectory() || !/^[a-f0-9]{16}$/u.test(ns) || protectedSet.has(ns)) continue;
      const directory = path.join(cacheRoot, "compiler", ns),
        sharedControl = await sharedControlNamespace(directory),
        output = sharedControl === null ? null : (outputs.get(ns) ?? sharedControl);
      let reason = !output ? "unmapped-output" : observed.has(ns) ? "custom-output-lock-present" : null;
      if (
        !reason &&
        (await lstat(path.join(directory, "build.lock")).catch((e) => {
          if (e.code === "ENOENT") return null;
          throw e;
        }))
      )
        reason = "namespace-build-lock-present";
      if (reason) {
        protectedSet.add(ns);
        reasons.push({ namespace: ns, reason });
        continue;
      }
      if (!apply) continue;
      if ((await realpath(directory)) !== directory) throw Error("redirected eviction namespace");
      const locks = [path.join(cacheRoot, commandOutputLockName(output)), path.join(directory, "build.lock")],
        owned = [];
      try {
        for (const file of locks) {
          const release = await acquireBuildLock(file);
          owned.push({ file, release, stamp: fileStamp(await lstat(file, { bigint: true })) });
        }
        const witnesses = owned.map(({ file, stamp }) => [file, stamp]);
        records.set(ns, witnesses);
        releases.push(...owned);
      } catch (error) {
        for (const record of owned.reverse()) await releaseOwned(record);
        protectedSet.add(ns);
        reasons.push({ namespace: ns, reason: "lease-unavailable", detail: error.message });
      }
    }
    let released = false;
    return {
      protectedDirs: [...protectedSet],
      reasons,
      token,
      release: async () => {
        if (released) return;
        released = true;
        held.delete(token);
        for (const record of releases.reverse()) await releaseOwned(record);
        for (const release of maintenanceReleases.reverse()) await release();
      },
    };
  } catch (error) {
    held.delete(token);
    for (const record of releases.reverse()) await releaseOwned(record);
    for (const release of maintenanceReleases.reverse()) await release();
    throw error;
  }
}
