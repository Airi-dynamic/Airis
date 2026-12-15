/** Automatic history only adopts outputs explicitly registered by new producers. */
import path from "node:path";
import { readFile, readdir, lstat, realpath, rm, unlink, mkdir } from "node:fs/promises";
import { livePathReferences } from "../../storage/cache/disk-retention.mjs";
import { digest } from "../../storage/content-identity.mjs";
import { randomUUID } from "node:crypto";
import { acquireBuildLock, commandOutputLockName } from "../../../platform/build-lock.mjs";
import { acquireLifecycleGate, alive, save, sha } from "../../storage/cache/disk-lifecycle.mjs";
import { ResourceHistory, managedHistoryTarget } from "./resource-history.mjs";
import { resourcePolicy } from "./resource-policy.mjs";
import { acquireCommandInputLock } from "../../command/inputs/command-acquisition-lock.mjs";
import {
  pruneCommandInputs,
  drainRetiredCommandInputs,
} from "../../command/inputs/command-input-snapshot.mjs";
import {
  readAcquisitionManifest,
  acquisitionManifestRoot,
} from "../../command/inputs/command-acquisition-record.mjs";
import { maintainOutputRetirements } from "../../output/gc/output-gc-maintenance.mjs";
import { maintainWorkspaceCaches, registeredCacheOwner } from "../../space/workspace-cache-maintenance.mjs";
import { loadCacheSettings } from "../../../scripts/config-runtime.mjs";
import { outputPreparation, retireOutputPreparation } from "../../output/completed-stage-retention.mjs";
const missing = (error) => {
  if (error.code === "ENOENT") return null;
  throw error;
};
export async function maintainGeneratedOutputs(
  root,
  { apply = false, historyRoot, keepLatest, archive = true } = {},
) {
  root = await realpath(root);
  const policy = resourcePolicy();
  historyRoot ??= policy.historyRoot;
  keepLatest ??= policy.keepLatest;
  if (!Number.isSafeInteger(keepLatest) || keepLatest < 1) throw Error("invalid history retention count");
  const archived = [],
    deferred = [];
  let history;
  if (apply && archive) {
    const store = new ResourceHistory(historyRoot);
    try {
      const recovery = await store.resumePending(root);
      deferred.push(...recovery.deferred);
      history = store;
    } catch (error) {
      deferred.push({
        path: historyRoot,
        code: error.code ?? "HISTORY_RECOVERY_FAILED",
        reason: error.message,
      });
    }
  }
  const directory = path.join(root, ".cache/disk-artifacts");
  const cacheOwner = await registeredCacheOwner(root, path.join(root, ".cache/site"));
  await mkdir(directory, { recursive: true });
  const release = await acquireLifecycleGate(path.join(root, ".cache/resource-retention-admission"));
  const candidates = [],
    retained = [],
    retired = [],
    successfulWorkflows = new Map();
  try {
    const groups = new Map();
    for (const name of archive ? await readdir(directory) : []) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const file = path.join(directory, name);
      if (!(await lstat(file)).isFile() || (await realpath(file)) !== file)
        throw Error("redirected output registry");
      const record = JSON.parse(await readFile(file, "utf8"));
      if (record.abi !== "disk-artifact/1" || name !== sha(record.path) + ".json")
        throw Error("invalid output registry");
      if (record.automaticHistory !== 1 || !record.workflow) continue;
      // Imported descriptors must neither win a local workflow slot nor
      // authorize a read, lock, archive or unlink through their old paths.
      if (!path.isAbsolute(record.path) || path.resolve(record.path) !== record.path)
        throw Error("invalid output registry path");
      if (!record.path.startsWith(root + path.sep)) {
        retained.push({ path: record.path, reason: "foreign-workspace" });
        continue;
      }
      if (cacheOwner || managedHistoryTarget(root, record.path)) {
        retained.push({ path: record.path, reason: cacheOwner ? "registered-cache" : "managed-cache" });
        continue;
      }
      if (record.successfulAt) {
        const used = String(record.lastUsedAt ?? record.createdAt);
        if (used > (successfulWorkflows.get(record.workflow) ?? ""))
          successfulWorkflows.set(record.workflow, used);
      }
      if (record.state === "running" && (await alive(record.owner))) {
        retained.push({ path: record.path, reason: "active-producer" });
        continue;
      }
      if (record.pinned) {
        retained.push({ path: record.path, reason: "explicit-pin" });
        continue;
      }
      if (!(await lstat(record.path).catch(missing)) && !record.historyId) {
        if (!record.successfulAt) {
          retired.push({ ...record, registry: file, emptyOutput: true });
          continue;
        }
        retained.push({ path: record.path, reason: "output-already-missing" });
        continue;
      }
      if (record.state === "retired" || (record.historyId && !(await lstat(record.path).catch(missing)))) {
        retired.push({ ...record, registry: file });
        continue;
      }
      // A transaction journal owns the previous CAS closure even after its
      // producer died. Only transaction recovery may release that namespace.
      if (
        record.cacheDirectory &&
        (await lstat(path.join(record.cacheDirectory, "state.json.journal")).catch(missing))
      ) {
        retained.push({ path: record.path, reason: "pending-output-transaction" });
        continue;
      }
      const rows = groups.get(record.workflow) ?? [];
      rows.push({ ...record, registry: file });
      groups.set(record.workflow, rows);
    }
    for (const rows of groups.values()) {
      rows.sort(
        (a, b) =>
          String(b.successfulAt ?? "").localeCompare(String(a.successfulAt ?? "")) ||
          String(b.finishedAt ?? b.createdAt).localeCompare(String(a.finishedAt ?? a.createdAt)) ||
          a.path.localeCompare(b.path),
      );
      let successes = 0;
      for (const row of rows) {
        if (row.successfulAt && successes++ < keepLatest) {
          retained.push({ path: row.path, reason: "recent-success" });
          continue;
        }
        candidates.push({
          path: row.path,
          run: row.run,
          description: row.description,
          workflow: row.workflow,
          registry: row.registry,
        });
        if (history) {
          const locks = [];
          try {
            const admission = path.join(root, ".cache/site", commandOutputLockName(row.path));
            for (const lock of [...new Set([admission, row.producerLock].filter(Boolean))].sort())
              locks.push(await acquireBuildLock(lock));
            const current = JSON.parse(await readFile(row.registry, "utf8"));
            if (
              current.run !== row.run ||
              current.pinned ||
              (current.state === "running" && (await alive(current.owner)))
            )
              continue;
            await save(row.registry, {
              ...current,
              current: false,
              historyRoot: current.historyRoot ?? historyRoot,
              historyId: current.historyId ?? randomUUID(),
              // Display archiving keeps the failed current request. A newer
              // successful request in this workflow retires its preparation.
              requestRetired:
                Boolean(row.successfulAt) ||
                rows.some(
                  (other) =>
                    other.successfulAt &&
                    String(other.lastUsedAt ?? other.createdAt) > String(row.lastUsedAt ?? row.createdAt),
                ),
            });
          } catch (error) {
            if (error.code !== "BUILD_LOCK_HELD") throw error;
            retained.push({ path: row.path, reason: "producer-lock" });
          } finally {
            for (const unlock of locks.reverse()) await unlock();
          }
        }
      }
    }
  } finally {
    await release();
  }
  if (history) {
    for (const candidate of candidates) {
      const current = await readFile(candidate.registry, "utf8").then(JSON.parse).catch(missing);
      if (!current || current.run !== candidate.run || current.current) continue;
      try {
        // Resume a committed copy after interruption instead of creating new history entries.
        const store = current.historyRoot ? new ResourceHistory(current.historyRoot) : history;
        const previous = await store.entry(current.historyId).catch(missing);
        const result = previous
          ? await store.resume(previous.id)
          : await store.archive(root, candidate.path, {
              description: candidate.description,
              task: candidate.workflow,
              id: current.historyId,
            });
        archived.push({ path: candidate.path, id: result.id });
        retired.push({ ...current, state: "retired", registry: candidate.registry });
      } catch (error) {
        deferred.push({ path: candidate.path, code: error.code ?? "ARCHIVE_FAILED", reason: error.message });
      }
    }
  }
  const cacheRetirement = [];
  if (apply)
    for (const row of retired) {
      try {
        if (!row.emptyOutput) {
          const history = new ResourceHistory(row.historyRoot ?? historyRoot);
          const record = await history.entry(row.historyId);
          if (record.hotState !== "retired") await history.resume(row.historyId);
        }
        cacheRetirement.push(
          await retireOutputCache(root, {
            ...row,
            requestRetired:
              row.requestRetired ||
              (successfulWorkflows.get(row.workflow) ?? "") > String(row.lastUsedAt ?? row.createdAt),
          }),
        );
      } catch (error) {
        deferred.push({
          path: row.path,
          code: error.code ?? "CACHE_RETIREMENT_FAILED",
          reason: error.message,
        });
      }
    }
  let inputRetirement;
  if (apply) {
    const storage = path.join(root, ".cache/command-inputs");
    const head = path.join(storage, "last-acquisition.json");
    if (await lstat(head).catch(missing)) {
      let unlock;
      try {
        unlock = await acquireCommandInputLock(path.join(storage, "command.lock"));
        const headBytes = await readFile(head),
          reference = JSON.parse(headBytes);
        const manifest = readAcquisitionManifest(head, { root });
        if (!headBytes.equals(await readFile(head)))
          throw Error("command acquisition changed during retirement");
        // Freshly verified manifests need not yet qualify for timestamp-based
        // memoization. The production v2 reference gives their exact owned path.
        const current =
          reference.abi === "command-input-acquisition-reference/2" &&
          reference.origin === root &&
          reference.identity === manifest.identity &&
          /^snapshot-[a-f0-9]{20}-[A-Za-z0-9]+\/command-inputs\.json$/.test(reference.manifest)
            ? path.dirname(path.join(storage, reference.manifest))
            : acquisitionManifestRoot(manifest);
        if (!current) throw Error("unverified command acquisition head");
        inputRetirement = await pruneCommandInputs({ root, directory: storage, current, keep: 2 });
      } catch (error) {
        deferred.push({
          path: storage,
          code: error.code ?? "INPUT_RETIREMENT_FAILED",
          reason: error.message,
        });
      } finally {
        await unlock?.();
      }
    }
    // Retirement names also recover an interrupted worker, even when there is
    // no command head (live preview audit runtimes do not publish that head).
    try {
      const disposal = await drainRetiredCommandInputs({ root, directory: storage });
      inputRetirement = { ...inputRetirement, disposal };
      deferred.push(...disposal.deferred);
    } catch (error) {
      deferred.push({ path: storage, code: error.code ?? "INPUT_RETIREMENT_FAILED", reason: error.message });
    }
  }
  // The periodic workspace pass owns the current renderer's capacity check.
  // Retired output configurations may still point to other cache roots.
  let outputRetirement, workspaceCaches;
  if (apply) {
    let workspaceCacheDir;
    try {
      workspaceCacheDir = loadCacheSettings(root).buildCacheDir;
    } catch (error) {
      deferred.push({ path: root, code: error.code ?? "CACHE_SETTINGS_FAILED", reason: error.message });
    }
    outputRetirement = cacheOwner
      ? { completed: [], deferred: [], caches: [], owner: cacheOwner }
      : await maintainOutputRetirements(root, { workspaceCacheDir });
    deferred.push(...outputRetirement.deferred);
    if (workspaceCacheDir) {
      workspaceCaches = await maintainWorkspaceCaches(root);
      deferred.push(...(workspaceCaches.deferred ?? []));
    }
  }
  return {
    root,
    apply,
    historyRoot,
    keepLatest,
    candidates,
    retained,
    archived,
    deferred,
    cacheRetirement,
    inputRetirement,
    outputRetirement: outputRetirement ?? null,
    workspaceCaches: workspaceCaches ?? null,
  };
}
async function retireOutputCache(root, row) {
  const locks = [];
  const directory = row.cacheDirectory,
    expected = digest(row.path).slice(0, 16);
  if (
    directory &&
    (!directory.startsWith(path.join(root, ".cache") + path.sep) ||
      path.basename(directory) !== expected ||
      path.basename(path.dirname(directory)) !== "compiler")
  )
    throw Error("invalid owned compiler cache");
  const admission = path.join(root, ".cache/site", commandOutputLockName(row.path));
  try {
    for (const file of [
      ...new Set(
        [admission, row.producerLock, directory && path.join(directory, "build.lock")].filter(Boolean),
      ),
    ].sort()) {
      if (!file.startsWith(root + path.sep)) throw Error("producer lock escaped workspace");
      locks.push(await acquireBuildLock(file));
    }
    const actual = await readFile(row.registry, "utf8").then(JSON.parse).catch(missing);
    const active = actual?.state === "running" && (await alive(actual.owner));
    const emptyFailure = row.emptyOutput && !actual?.successfulAt && !active;
    if (
      !actual ||
      actual.run !== row.run ||
      actual.pinned ||
      active ||
      (actual.current && !emptyFailure) ||
      (await lstat(row.path).catch(missing))
    )
      return { path: row.path, retired: false, reason: "output-reused" };
    if (directory) {
      if (await outputPreparation({ root, output: row.path })) {
        if (!actual.requestRetired && !row.requestRetired)
          return { path: row.path, retired: false, reason: "current-output-preparation" };
        await retireOutputPreparation({ root, output: row.path });
      }
      if ((await realpath(directory)) !== directory) throw Error("redirected owned compiler cache");
      if (await lstat(path.join(directory, "state.json.journal")).catch(missing))
        throw Object.assign(Error("pending output transaction retains its CAS namespace"), {
          code: "RETIREMENT_DEFERRED",
        });
      if ((await livePathReferences(root, [directory])).length)
        throw Object.assign(Error("active compiler cache readers"), { code: "RETIREMENT_DEFERRED" });
      // Keep the namespace lock in place throughout deletion; releasing it
      // leaves a tiny empty directory rather than admitting a writer mid-rm.
      for (const name of await readdir(directory))
        if (name !== "build.lock") await rm(path.join(directory, name), { recursive: true });
    }
    await unlink(row.registry);
    await unlink(path.join(root, ".cache/site/output-retirements", digest(row.path) + ".json")).catch(
      missing,
    );
    return { path: row.path, cacheDirectory: directory ?? null, retired: true };
  } finally {
    for (const release of locks.reverse()) await release();
  }
}
