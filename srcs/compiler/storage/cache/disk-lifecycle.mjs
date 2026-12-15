/** Owned generated outputs and a reader/maintenance exclusion protocol.
 * No age-based deletion and no process-name-based proof of ownership. */
import path from "node:path";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { withStorageObservation } from "../storage-observation.mjs";

import { isSemanticHeadPath, validateSemanticContext } from "../../symbols/semantic-context-claims.mjs";
import { readFile, mkdir, unlink, realpath, statfs } from "node:fs/promises";
const scope = new AsyncLocalStorage();
import {
  sha,
  beneath,
  processIdentity,
  alive,
  acquireLifecycleGate,
  acquireReader,
  acquireMaintenance,
  exact,
  save as writeLifecycleRecord,
} from "./storage-lifecycle.mjs";
export { sha, beneath, processIdentity, alive, acquireLifecycleGate, acquireReader, acquireMaintenance };
export const save = (file, value) => writeLifecycleRecord(file, value, admitSemanticWrite);
export function recordSemanticObject(cache, hash, write = false) {
  const s = scope.getStore();
  if (s && s.aliases.has(path.resolve(cache)) && /^[a-f0-9]{64}$/u.test(hash) && (s.capture || write))
    s.objects.add(hash);
}
/** Bound unchecked write admissions, including allocation rounding. Checks
 * serialize, latch failures, and reserve one chunk above the disk floor. */
export function createWriteGuard(
  check,
  { chunkBytes = 64 * 2 ** 20, intervalMs = 5000, clock = Date.now } = {},
) {
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 4096 || intervalMs < 0)
    throw Error("invalid write guard");
  let totalBytes = 0;
  let admitted = chunkBytes,
    checkedAt = 0,
    pending = Promise.resolve();
  const guard = (bytes) => {
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw Error("invalid write size");
    const allocated = Math.ceil(Math.max(1, bytes) / 4096) * 4096;
    const next = pending.then(async () => {
      if (admitted + allocated > chunkBytes || clock() - checkedAt >= intervalMs) {
        await check({ reservedBytes: allocated + chunkBytes });
        admitted = 0;
        checkedAt = clock();
      }
      admitted += allocated;
      totalBytes += allocated;
    });
    pending = next;
    return next;
  };
  guard.statistics = () => ({ allocatedAdmissionBytes: totalBytes });
  return guard;
}
export async function admitSemanticWrite(file, bytes) {
  const state = scope.getStore();
  if (!state) return;
  file = path.resolve(file);
  if ([...state.aliases].some((cache) => beneath(cache, file))) {
    if (!state.writeGuard && state.diskAdmission) await admitSemanticWork(state.diskAdmission);
    await state.writeGuard?.(bytes);
  }
}
export function recordSemanticPublication(file, bytes) {
  const state = scope.getStore();
  if (!state) return;
  for (const cache of state.aliases) {
    const relative = path.relative(cache, path.resolve(file));
    if (/^blobs\/[a-f0-9]{2}\/[a-f0-9]{64}$/u.test(relative)) {
      recordSemanticObject(cache, path.basename(file), true);
      return;
    }
    if (state.epoch && isSemanticHeadPath(relative)) {
      state.heads.set(relative, { file: relative, witness: sha(bytes) });
      return;
    }
  }
}
export async function withSemanticLease(cache, request, operation, { implementation, diskAdmission } = {}) {
  if (implementation !== undefined && !/^[a-f0-9]{64}$/u.test(implementation))
    throw Error("invalid semantic epoch");
  if (!/^[a-f0-9]{64}$/u.test(request)) throw Error("invalid semantic context request");
  const alias = path.resolve(cache);
  cache = await realpath(cache);
  const existing = scope.getStore();
  if (existing?.cache === cache) return operation();
  const release = await acquireReader(cache, { request }),
    file = path.join(cache, "semantic-contexts", request + ".json");
  const epoch = implementation ? sha(request + ":" + implementation) : undefined;
  const state = {
    cache,
    aliases: new Set([alias, cache]),
    objects: new Set(),
    heads: new Map(),
    capture: true,
    epoch,
    diskAdmission,
  };
  // First successful run captures a complete set. Later runs append changed
  // admissions; old membership is not discarded on a presentation-only hit.
  try {
    const previous = await readFile(file, "utf8")
      .then(JSON.parse)
      .catch((e) => {
        if (e.code === "ENOENT") return null;
        throw e;
      });
    if (previous) {
      validateSemanticContext(previous);
      if (previous.request !== request || previous.abi === "semantic-head-claims/1")
        throw Error("mismatched semantic context pointer");
    }
    state.capture = !previous || (epoch !== undefined && previous.epoch !== epoch);
    return await scope.run(state, async () => {
      const result = await withStorageObservation(
        {
          object: recordSemanticObject,
          admit: admitSemanticWrite,
          publication: recordSemanticPublication,
        },
        operation,
      );
      if (state.capture || state.objects.size || state.heads.size) {
        const objects = [...state.objects].sort();
        const target = state.capture
          ? file
          : path.join(
              cache,
              "semantic-context-deltas",
              epoch ?? request,
              sha(JSON.stringify([objects, [...state.heads]])) + ".json",
            );
        if (state.capture && previous?.epoch && previous.epoch !== epoch) {
          await save(path.join(cache, "semantic-context-history", previous.epoch + ".json"), {
            abi: "semantic-head-claims/1",
            request,
            epoch: previous.epoch,
            heads: previous.heads ?? [],
          });
        }
        await save(
          target,
          epoch
            ? {
                abi: "semantic-context/2",
                request,
                epoch,
                implementation,
                objects,
                heads: [...state.heads.values()],
              }
            : { abi: "semantic-context/1", request, objects },
        );
      }
      return result;
    });
  } finally {
    try {
      if (state.releaseDisk && state.writeGuard)
        await state.releaseDisk
          .observe(state.writeGuard.statistics().allocatedAdmissionBytes)
          .catch((error) => console.warn("[disk] phase history observation skipped: " + error.message));
    } finally {
      await state.releaseDisk?.();
      await release();
    }
  }
}
export async function admitSemanticWork(options) {
  const state = scope.getStore();
  if (state && !state.releaseDisk) {
    // Snapshot capture can publish before the complete-index hit is known.
    // The first write starts admission lazily; concurrent first writes share
    // one promise/reservation, and a failed admission stays failed this run.
    state.diskAdmissionPending ??= (async () => {
      state.releaseDisk = await reserveDisk(path.dirname(state.cache), { ...options, purpose: "semantic" });
      state.writeGuard = createWriteGuard(state.releaseDisk.check);
    })();
    await state.diskAdmissionPending;
  }
}

export async function checkDiskSpace(
  root,
  { minimumFreeBytes = 20 * 2 ** 30, pressureFreeBytes = 32 * 2 ** 30, reservedBytes = 0 } = {},
) {
  const info = await statfs(root),
    availableBytes = info.bavail * info.bsize;
  if (
    !Number.isSafeInteger(minimumFreeBytes) ||
    minimumFreeBytes < 0 ||
    !Number.isSafeInteger(reservedBytes) ||
    reservedBytes < 0 ||
    pressureFreeBytes < minimumFreeBytes
  )
    throw Error("invalid disk watermarks");
  if (availableBytes - reservedBytes < minimumFreeBytes)
    throw Object.assign(
      Error(
        "磁盘空间不足：可用 " +
          (availableBytes / 2 ** 30).toFixed(2) +
          " GiB，安全余量 " +
          (minimumFreeBytes / 2 ** 30).toFixed(2) +
          " GiB；请先 make space ACTION=disk；全盘占用与整理计划见 make space",
      ),
      { code: "DISK_PRESSURE", availableBytes, reservedBytes },
    );
  return { availableBytes, pressure: availableBytes - reservedBytes < pressureFreeBytes, minimumFreeBytes };
}
// Every holder of the volume admission gate only reads reservations and runs
// one statfs. Parallel project lanes queue on it while CPU-bound mergers delay
// each holder's release, so a fixed total wait turned ordinary contention into
// a failed project. Wait behind a verified live owner; dead owners are still
// reclaimed and an unverifiable gate keeps its finite deadline.
const ADMISSION_GATE = Object.freeze({ waitMs: 10000, waitForOwner: true });
export async function reserveDisk(
  cache,
  {
    minimumFreeBytes = 20 * 2 ** 30,
    pressureFreeBytes = 32 * 2 ** 30,
    estimatedBytes = 2 * 2 ** 30,
    resourceDirectory,
    root,
    purpose = "build",
  } = {},
) {
  cache = await realpath(cache);
  if (!/^[a-z][a-z0-9-]{0,63}$/u.test(purpose)) throw Error("invalid disk phase purpose");
  const historyFile = path.join(cache, "disk-stage-history", purpose + ".json");
  const existingHistory = await realpath(historyFile).catch((e) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  if (existingHistory && existingHistory !== historyFile) throw Error("redirected disk phase history");
  const history = await readFile(historyFile, "utf8")
    .then(JSON.parse)
    .catch((e) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
  if (
    history &&
    (history.abi !== "disk-stage-history/1" ||
      !Array.isArray(history.samples) ||
      history.samples.some((v) => !Number.isSafeInteger(v) || v < 0))
  )
    throw Error("invalid disk phase history");
  // Observed admitted allocations are an upper bound, not actual free-space
  // gains. Use bounded recent samples and retain the explicit configured floor.
  const measured = Math.max(0, ...(history?.samples ?? []));
  estimatedBytes = Math.max(estimatedBytes, Math.ceil(measured * 1.1));
  // One statfs on the normal path. Expensive inventories are explicit
  // maintenance, except for already-registered expendable outputs under
  // pressure; never bootstrap/adopt unknown directories automatically.
  const space = await statfs(cache);
  if (root && space.bavail * space.bsize - estimatedBytes < pressureFreeBytes) {
    const { frozenCommandOrigin } = await import("../../command/inputs/command-input-origin.mjs");
    root = (await frozenCommandOrigin(root)) ?? root;
    const { retireRegisteredArtifacts } = await import("./disk-retention.mjs");
    await retireRegisteredArtifacts(root);
  }
  const { volumeReservationDirectory, readVolumeReservations } =
    await import("../../space/volume-budget.mjs");
  const { directory, volume } = await volumeReservationDirectory(cache, resourceDirectory);
  const gate = path.join(directory, "admission");
  await mkdir(directory, { recursive: true });
  const releaseGate = await acquireLifecycleGate(gate, ADMISSION_GATE);
  let file;
  try {
    let reservedBytes = estimatedBytes;
    for (const reservation of await readVolumeReservations(directory, { prune: true }))
      reservedBytes += reservation.bytes;
    await checkDiskSpace(cache, { minimumFreeBytes, pressureFreeBytes, reservedBytes });
    file = path.join(directory, process.pid + "-" + randomUUID() + ".json");
    await save(file, {
      abi: "disk-reservation/1",
      owner: await processIdentity(),
      bytes: estimatedBytes,
      volume,
      cache,
      purpose,
    });
  } finally {
    await releaseGate();
  }
  const release = async () =>
    unlink(file).catch((e) => {
      if (e.code !== "ENOENT") throw e;
    });
  release.reservationDirectory = directory;
  release.volume = volume;
  release.check = async ({ reservedBytes = 0 } = {}) => {
    const done = await acquireLifecycleGate(gate, ADMISSION_GATE);
    try {
      let outstanding = reservedBytes;
      for (const reservation of await readVolumeReservations(directory, { prune: true }))
        if (reservation.file !== file) outstanding += reservation.bytes;
      return await checkDiskSpace(cache, { minimumFreeBytes, pressureFreeBytes, reservedBytes: outstanding });
    } finally {
      await done();
    }
  };
  release.observe = async (allocatedBytes) => {
    if (!Number.isSafeInteger(allocatedBytes) || allocatedBytes < 0)
      throw Error("invalid disk phase observation");
    // All reservation/history publishers share this short admission gate.
    const done = await acquireLifecycleGate(gate, ADMISSION_GATE);
    try {
      await mkdir(path.dirname(historyFile), { recursive: true });
      await exact(path.dirname(historyFile));
      const existing = await realpath(historyFile).catch((e) => {
        if (e.code === "ENOENT") return null;
        throw e;
      });
      if (existing && existing !== historyFile) throw Error("redirected disk phase history");
      const latest = await readFile(historyFile, "utf8")
        .then(JSON.parse)
        .catch((e) => {
          if (e.code === "ENOENT") return null;
          throw e;
        });
      if (
        latest &&
        (latest.abi !== "disk-stage-history/1" ||
          !Array.isArray(latest.samples) ||
          latest.samples.some((v) => !Number.isSafeInteger(v) || v < 0))
      )
        throw Error("invalid disk phase history");
      await save(historyFile, {
        abi: "disk-stage-history/1",
        purpose,
        samples: [...(latest?.samples ?? []), allocatedBytes].slice(-8),
      });
    } finally {
      await done();
    }
  };
  return release;
}
