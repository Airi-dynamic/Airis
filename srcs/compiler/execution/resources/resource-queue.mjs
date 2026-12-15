import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { watch as watchDirectory } from "node:fs";
import { open, readFile, readdir, unlink, realpath, lstat, rename } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { acquireBuildLock } from "../../../platform/build-lock.mjs";
import { hostResourceDirectory, hostMaintenanceTool } from "./host-resource-state.mjs";
import { durableHistoryWrite, makeHistoryDirectory } from "../../storage/proofs/durable-history.mjs";
import { alive, processIdentity, sha } from "../../storage/cache/disk-lifecycle.mjs";
import { resourcePolicy } from "./resource-policy.mjs";
import { maintainGeneratedOutputs } from "./resource-manager.mjs";
import { ensureSpaceSentinel } from "../../space/space-ensure.mjs";
import { maintainWorkspaceCaches, registeredCacheOwner } from "../../space/workspace-cache-maintenance.mjs";
import { registerMaintenanceWorkspace } from "../../authoring/maintenance-workspaces.mjs";
const absent = (error) => {
  if (error.code === "ENOENT") return null;
  throw error;
};
const stateFile = (directory) => path.join(directory, "maintenance.json");
const requestKey = (value) =>
  value.kind === "publication-retirement"
    ? value.version === 1
      ? sha(JSON.stringify([value.root, value.outputRoot, value.kind, value.pendingRetirement.target]))
      : sha(
          JSON.stringify([
            value.kind,
            value.pendingRetirement.target,
            value.pendingRetirement.stampFile ?? null,
          ]),
        )
    : value.kind === "workspace-cache-maintenance"
      ? sha("workspace-cache-maintenance:" + value.root)
      : sha(value.root);
// Serialize the short record mutations, never the maintenance work itself.
async function mutateRequest(directory, key, update) {
  const file = path.join(directory, "maintenance-queue", key + ".json");
  await makeHistoryDirectory(path.join(directory, "maintenance-request-locks"));
  let release;
  for (let attempt = 0; !release; attempt++) {
    try {
      release = await acquireBuildLock(path.join(directory, "maintenance-request-locks", key + ".lock"));
    } catch (error) {
      if (error.code !== "BUILD_LOCK_HELD" || attempt >= 200) throw error;
      await delay(5);
    }
  }
  try {
    const previous = await readFile(file, "utf8").then(JSON.parse).catch(absent);
    const next = await update(previous);
    if (next === null && previous) await unlink(file);
    else if (next !== undefined && next !== null) await durableHistoryWrite(file, JSON.stringify(next));
    return next;
  } finally {
    await release();
  }
}
export async function registerPublicationRequest(request, { directory = hostResourceDirectory() } = {}) {
  directory = path.resolve(directory);
  const row = {
    ...request,
    version: 2,
    kind: "publication-retirement",
    nonce: randomUUID(),
    requestedAt: new Date().toISOString(),
    registeredBy: await processIdentity(),
    state: "registered",
  };
  const key = requestKey(row);
  let accepted = row;
  await mutateRequest(directory, key, (previous) => {
    if (
      previous &&
      ["registered", "pending", "deferred"].includes(previous.state) &&
      previous.root === row.root &&
      previous.outputRoot === row.outputRoot &&
      JSON.stringify(previous.pendingRetirement) === JSON.stringify(row.pendingRetirement) &&
      JSON.stringify(previous.publication) === JSON.stringify(row.publication) &&
      JSON.stringify(previous.target) === JSON.stringify(row.target)
    ) {
      accepted = previous;
      return;
    }
    return row;
  });
  return { directory, key, nonce: accepted.nonce };
}
export async function activatePublicationRequest(ticket, { start = true } = {}) {
  if (!ticket) return false;
  if (!/^[a-f0-9]{64}$/.test(ticket.key) || !path.isAbsolute(ticket.directory))
    throw Error("invalid maintenance ticket");
  let activated = false,
    authorized = false;
  await mutateRequest(ticket.directory, ticket.key, (row) => {
    if (row?.kind !== "publication-retirement" || row.nonce !== ticket.nonce) return;
    if (row.state !== "registered") {
      // Reused durable requests still need an executor after its prior worker
      // exits. Keep their nonce/state; startWorker checks the live owner.
      authorized = ["pending", "deferred", "running"].includes(row.state);
      return;
    }
    authorized = true;
    activated = true;
    const due = (row.pendingRetirement.notBefore ?? 0) * 1000;
    return due > Date.now()
      ? { ...row, state: "deferred", retryAt: new Date(due).toISOString() }
      : { ...row, state: "pending" };
  });
  if (authorized && start) await startWorker(ticket.directory);
  return activated;
}
async function queueRows(directory) {
  const rows = [];
  for (const name of await readdir(path.join(directory, "maintenance-queue")).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  })) {
    if (/^[a-f0-9]{64}\.json\.[a-f0-9-]+\.pending$/.test(name)) continue;
    if (!/^[a-f0-9]{64}\.json$/.test(name)) throw Error("invalid resource queue entry");
    const file = path.join(directory, "maintenance-queue", name);
    let value;
    try {
      if (!(await lstat(file)).isFile() || (await realpath(file)) !== file)
        throw Error("redirected resource queue");
      value = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (
      ![1, 2].includes(value.version) ||
      (value.kind !== undefined &&
        !["publication-retirement", "workspace-cache-maintenance"].includes(value.kind)) ||
      (value.kind === "workspace-cache-maintenance" && value.cacheOnly !== true) ||
      (value.cacheOnly !== undefined && typeof value.cacheOnly !== "boolean") ||
      name !== requestKey(value) + ".json"
    )
      throw Error("invalid resource request");
    rows.push({ ...value, file });
  }
  return rows;
}

// Periodic requests are hints, not ownership claims. Disappeared experiments
// cannot consume their requests. Preserve the last record off the active queue
// under its mutation lock. A later producer at that path gets a fresh nonce.
// A configured publication may own remote work after its root goes. A
// loopback store lives entirely in its report, endpoint and object directory.
// Preserve the ticket and authority when all three have disappeared.
async function vanishedLoopback(row) {
  if (
    row.state !== "blocked" ||
    row.target?.kind !== "loopback" ||
    typeof row.report !== "string" ||
    !path.isAbsolute(row.report) ||
    path.resolve(row.report) !== row.report ||
    !row.pendingRetirement?.target
  )
    return false;
  if (row.registeredBy && (await alive(row.registeredBy))) return false;
  for (const suffix of ["", ".endpoint.json", ".objects"]) {
    if (await lstat(row.report + suffix).catch(absent)) return false;
  }
  // A redirected or inaccessible ancestor is not evidence of absence.
  let parent = path.dirname(row.report);
  while (!(await lstat(parent).catch(absent))) parent = path.dirname(parent);
  const actual = await realpath(parent);
  if (actual === parent) return true;
  // Registrations can migrate the original .cache/site into an owned
  // projection. Accept only that authenticated redirect and no nested ones.
  const cache = path.join(row.root, ".cache/site");
  if (parent !== cache && !parent.startsWith(cache + path.sep)) return false;
  const owner = await registeredCacheOwner(row.root, cache);
  return Boolean(owner && actual === path.join(owner, ".cache/site", path.relative(cache, parent)));
}

async function inactiveWorkspace(row, directory) {
  if (row.kind === "publication-retirement")
    return (await vanishedLoopback(row)) ? "loopback-store-absent" : null;
  if (directory && row.state === "blocked" && !row.kind && row.failures?.length === 1) {
    const policy = resourcePolicy(directory),
      failure = row.failures[0];
    // A failed wake for the former history root cannot be retried by
    // the new periodic owner. Preserve it without touching the old tree.
    if (
      policy.periodicWorkspaces &&
      !policy.periodicWorkspaces.includes(row.root) &&
      failure.code === "EACCES" &&
      typeof failure.path === "string" &&
      failure.path !== policy.historyRoot &&
      path.basename(failure.path) === "history"
    )
      return "inactive-history-owner";
  }
  if (!(await lstat(row.root).catch(absent))) return "workspace-absent";
  if (
    (row.cacheOnly ||
      (row.state === "blocked" &&
        row.failures?.length === 1 &&
        row.failures[0].reason === "redirected maintenance cache root")) &&
    row.state &&
    (await registeredCacheOwner(row.root, path.join(row.root, ".cache/site")))
  )
    return "registered-cache";
  if (
    row.cacheOnly &&
    (await realpath(row.root)) === row.root &&
    !(await lstat(path.join(row.root, "project.yaml")).catch(absent)) &&
    !(await lstat(path.join(row.root, "config/bootstrap.json")).catch(absent))
  )
    return "workspace-not-configured";
  return null;
}

async function parkInactive(directory, row) {
  const key = requestKey(row);
  return (
    (await mutateRequest(directory, key, async (current) => {
      if (!current || current.nonce !== row.nonce || current.state !== row.state) return;
      const reason = await inactiveWorkspace(current, directory);
      if (!reason) return;
      const archive = reason === "loopback-store-absent" ? "inactive-loopbacks" : "inactive-workspaces";
      await durableHistoryWrite(
        path.join(directory, archive, key + ".json"),
        JSON.stringify({ version: 1, reason, request: current }),
      );
      return null;
    })) === null
  );
}
export async function startWorker(directory = hostResourceDirectory(), { handoff = false } = {}) {
  // The outer launcher wakes the queue from the stable host mount. A worker
  // living through a grace period must not retain an isolated command tree.
  if (process.env.AIRI_DOCS_PRIVATE_PROJECTION === "1") return;
  // A launcher inside an outer user namespace (for example an isolated
  // offline build) cannot inspect the host's readers. Leave its durable
  // requests to the host worker instead of retaining a restricted mount.
  if (process.platform === "linux") {
    const mapping = async (pid) => readFile("/proc/" + pid + "/uid_map", "utf8").catch(() => null);
    if ((await mapping("self")) !== (await mapping("1"))) return;
  }
  let release;
  try {
    release = await acquireBuildLock(path.join(directory, "maintenance-start.lock"));
  } catch (error) {
    if (error.code === "BUILD_LOCK_HELD") return;
    throw error;
  }
  try {
    const state = await readFile(stateFile(directory), "utf8").then(JSON.parse).catch(absent);
    if (state?.phase === "running" && (await alive(state.owner))) return;
    const starting = await readFile(path.join(directory, "maintenance-start.json"), "utf8")
      .then(JSON.parse)
      .catch(absent);
    if (starting?.owner && !(handoff && starting.owner.pid === process.pid) && (await alive(starting.owner)))
      return;
    const logFile = path.join(directory, "maintenance.log");
    const info = await lstat(logFile).catch(absent);
    if (info && (!info.isFile() || (await realpath(logFile)) !== logFile))
      throw Error("redirected maintenance log");
    if (info?.size > 8 * 2 ** 20) await rename(logFile, logFile + ".previous");
    const log = await open(logFile, "a", 0o600);
    try {
      const child = spawn(process.execPath, [hostMaintenanceTool("resource-maintenance-worker.mjs")], {
        detached: true,
        stdio: ["ignore", log.fd, log.fd],
        env: { ...process.env, AIRI_DOCS_RESOURCE_STATE: directory },
      });
      child.unref();
      await new Promise((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      // A spawned worker has not necessarily published its running state yet.
      // Keep this exact process identity separate from the worker's own report,
      // so concurrent requests neither spawn duplicates nor overwrite its exit.
      const owner = await processIdentity(child.pid);
      if (owner)
        await durableHistoryWrite(
          path.join(directory, "maintenance-start.json"),
          JSON.stringify({ version: 1, owner, startedAt: new Date().toISOString() }),
        );
    } finally {
      await log.close();
    }
  } finally {
    await release();
  }
}
export async function requestResourceMaintenance(
  root,
  {
    directory = hostResourceDirectory(),
    start = true,
    currentOutputs = false,
    wakeSpace = true,
    cacheOnly = false,
  } = {},
) {
  // Host-wide governance (experiments, previews, tmp, data disk) rides on the same trigger.
  if (start && wakeSpace) ensureSpaceSentinel({ space: path.join(path.resolve(directory), "space") });
  root = await realpath(root);
  if (cacheOnly) {
    if (await inactiveWorkspace({ root, cacheOnly })) return;
    root = (await registeredCacheOwner(root, path.join(root, ".cache/site"))) ?? root;
  }
  const selected = resourcePolicy(directory).periodicWorkspaces;
  if (!selected || selected.includes(root)) await registerMaintenanceWorkspace(path.resolve(directory), root);
  else if (cacheOnly) return;
  // Older bundled workers reject unknown request kinds. Keep periodic cache
  // requests in their own queue so they cannot strand ordinary build work.
  if (cacheOnly) directory = path.join(directory, "workspace-caches");
  if (
    !currentOutputs &&
    (!resourcePolicy(directory).automaticHistory || process.env.AIRI_DOCS_AUTOMATIC_HISTORY === "0")
  )
    return;
  root = await realpath(root);
  directory = path.resolve(directory);
  await makeHistoryDirectory(path.join(directory, "maintenance-queue"));
  // A pending pass has not taken its input view yet. All requests before its
  // claim are covered together; a request during running work gets a new nonce.
  await mutateRequest(
    directory,
    requestKey({ root, kind: cacheOnly ? "workspace-cache-maintenance" : undefined }),
    (previous) =>
      previous?.state === "pending"
        ? undefined
        : {
            version: 1,
            root,
            kind: cacheOnly ? "workspace-cache-maintenance" : undefined,
            cacheOnly,
            nonce: randomUUID(),
            requestedAt: new Date().toISOString(),
            state: "pending",
          },
  );
  if (start) await startWorker(directory);
}

async function waitForQueue(directory, rows) {
  const fingerprint = (values) =>
    JSON.stringify(values.map((row) => [row.nonce, row.state, row.retryAt]).sort());
  const due = Math.min(
    ...rows.filter((row) => row.state === "deferred").map((row) => Date.parse(row.retryAt)),
  );
  const timeout = Math.min(2 ** 31 - 1, Math.max(1, due - Date.now()));
  let watcher, timer, finish;
  const changed = new Promise((resolve) => {
    finish = resolve;
  });
  try {
    watcher = watchDirectory(path.join(directory, "maintenance-queue"), () => finish());
    watcher.on("error", () => finish());
    // Close the read/watch gap. Events only wake a fresh durable queue read.
    if (fingerprint(await queueRows(directory)) !== fingerprint(rows)) return;
    timer = setTimeout(finish, timeout);
    await changed;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await delay(Math.min(timeout, 30000));
  } finally {
    clearTimeout(timer);
    watcher?.close();
  }
}

export async function drainResourceMaintenance({ directory = hostResourceDirectory(), once = false } = {}) {
  directory = path.resolve(directory);
  await makeHistoryDirectory(directory);
  let release;
  try {
    release = await acquireBuildLock(path.join(directory, "maintenance.lock"));
  } catch (error) {
    if (error.code === "BUILD_LOCK_HELD") {
      if (!once) return { state: "already-running" };
      // An older worker may be sleeping through a long publication grace
      // period. It cannot claim a blocked hint. Archive only inactive ones,
      // checking the nonce and the reason again under the request lock.
      let parked = 0;
      for (const row of await queueRows(directory))
        if (
          row.state === "blocked" &&
          (await inactiveWorkspace(row, directory).catch(() => null)) &&
          (await parkInactive(directory, row))
        )
          parked++;
      return { state: "already-running", parked };
    }
    throw error;
  }
  const owner = await processIdentity(),
    startedAt = new Date().toISOString(),
    results = [];
  let handoff = false;
  let processedTotal = 0,
    archivedTotal = 0;
  const publish = (extra) =>
    durableHistoryWrite(
      stateFile(directory),
      JSON.stringify({
        version: 1,
        owner,
        startedAt,
        ...extra,
      }),
    );
  try {
    // A deferred publication can keep the same module graph resident across
    // days of deployments. Reload only between requests, after a queue wake.
    const generation = async () =>
      Promise.all(
        ["resource-queue", "resource-manager", "resource-history", "resource-policy"].map(async (name) =>
          sha(await readFile(new URL("./" + name + ".mjs", import.meta.url))),
        ),
      );
    const initial = once ? null : JSON.stringify(await generation());
    await publish({ phase: "running" });
    let parked = 0;
    for (let pass = 0; !once || pass < 1; pass++) {
      const rows = await queueRows(directory);
      const ready = [];
      for (const row of rows) {
        if (
          (pass === 0 || row.state !== "blocked") &&
          (await inactiveWorkspace(row, directory).catch(() => null)) &&
          (await parkInactive(directory, row))
        ) {
          parked++;
          continue;
        }
        if (
          row.state === "pending" ||
          row.state === "running" ||
          (row.state === "deferred" && Date.parse(row.retryAt) <= Date.now()) ||
          (row.kind === "publication-retirement" &&
            row.state === "registered" &&
            !(await alive(row.registeredBy)))
        )
          ready.push(row);
      }
      if (!ready.length) {
        if (!once && rows.some((row) => row.state === "deferred")) {
          await waitForQueue(directory, rows);
          if (JSON.stringify(await generation()) !== initial) {
            handoff = true;
            break;
          }
          continue;
        }
        break;
      }
      for (const row of ready) {
        let result, error;
        try {
          const claimed = await mutateRequest(directory, requestKey(row), async (current) =>
            current?.nonce === row.nonce &&
            (current.state !== "registered" || !(await alive(current.registeredBy)))
              ? { ...current, state: "running" }
              : undefined,
          );
          if (!claimed) continue;
          if (row.kind === "publication-retirement") {
            const { runPublicationMaintenance, recordPublicationMaintenance } =
              await import("../../publication/delivery/publication-maintenance.mjs");
            result = await runPublicationMaintenance(row);
            await recordPublicationMaintenance(directory, requestKey(row), result);
          } else {
            if ((await realpath(row.root)) !== row.root)
              throw Error("workspace moved; inspect resource request");
            const policy = resourcePolicy(directory);
            if (row.cacheOnly) {
              const workspaceCaches = await maintainWorkspaceCaches(row.root);
              result = { archived: [], deferred: workspaceCaches.deferred ?? [], workspaceCaches };
            } else
              result = await maintainGeneratedOutputs(row.root, {
                apply: true,
                historyRoot: policy.historyRoot,
                keepLatest: policy.keepLatest,
                archive: policy.automaticHistory && process.env.AIRI_DOCS_AUTOMATIC_HISTORY !== "0",
              });
          }
        } catch (e) {
          error = { code: e.code ?? "MAINTENANCE_FAILED", reason: e.message };
        }
        const failures = error ? [error] : result.deferred;
        await mutateRequest(directory, requestKey(row), (current) => {
          if (current?.nonce !== row.nonce) return;
          if (failures.length) {
            const retry = failures.every(
              (failure) =>
                [
                  "HOST_MEMORY_BUSY",
                  "DISK_PRESSURE",
                  "RETIREMENT_DEFERRED",
                  "BUILD_LOCK_HELD",
                  "PUBLICATION_RETIREMENT_PENDING",
                ].includes(failure.code) || /active|protected|lock|changed/i.test(failure.reason),
            );
            const due = Math.max(
              Date.now() + 30000,
              ...failures.map((failure) => (failure.retryAt ?? 0) * 1000),
            );
            return {
              ...current,
              state: retry ? "deferred" : "blocked",
              retryAt: new Date(due).toISOString(),
              failures,
            };
          }
          return null;
        });
        results.push({
          root: row.root,
          kind: row.kind,
          archived: result?.archived ?? [],
          failures,
          metrics: result?.metrics,
          workspaceCaches: result?.workspaceCaches,
        });
        processedTotal++;
        archivedTotal += result?.archived.length ?? 0;
        if (results.length > 32) results.shift();
        await publish({
          phase: "running",
          last: {
            root: row.root,
            at: new Date().toISOString(),
            archived: result?.archived.length ?? 0,
            failures,
            workspaceCaches: result?.workspaceCaches,
          },
        });
      }
    }
    await publish({
      phase: "idle",
      finishedAt: new Date().toISOString(),
      processed: processedTotal,
      archived: archivedTotal,
      parked,
    });
  } finally {
    await release();
  }
  // A request arriving during exit must not be stranded behind the old lock.
  if (!once && (handoff || (await queueRows(directory)).some((row) => row.state === "pending")))
    await startWorker(directory, { handoff });
  return { state: "complete", results };
}
