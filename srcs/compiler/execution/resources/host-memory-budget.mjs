/** Per-workspace execution envelopes with host-wide physical pressure checks.
 * An envelope bounds local scheduling; it is not resident memory. */
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, readdir, unlink, realpath } from "node:fs/promises";
import { processIdentity, alive, save } from "../../storage/cache/disk-lifecycle.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { task } from "../../../platform/task-progress.mjs";
const GiB = 2 ** 30;
const execute = promisify(execFile);
import { hostResourceDirectory } from "./host-resource-state.mjs";
export { hostResourceDirectory } from "./host-resource-state.mjs";
export async function availableMemory() {
  if (process.platform === "linux") {
    const text = await readFile("/proc/meminfo", "utf8");
    return Number(text.match(/^MemAvailable:\s*(\d+)/m)?.[1] ?? 0) * 1024;
  }
  if (process.platform === "darwin") {
    // libuv 1.52 counts Mach free + inactive + purgeable pages as available.
    // os.freemem() counts only free pages and rejects a cache-filled Mac.
    // https://github.com/libuv/libuv/blob/v1.52.0/src/unix/darwin.c#L121
    const [major, minor] = process.versions.uv.split(".").map(Number);
    if (major > 1 || minor >= 52) return process.availableMemory();
    // Node 22's libuv 1.51 has no reclaimable-memory implementation yet.
    // vm_stat prints speculative pages separately from its "Pages free".
    const { stdout } = await execute("/usr/bin/vm_stat", [], { encoding: "utf8" });
    const pageSize = Number(stdout.match(/page size of (\d+) bytes/u)?.[1]),
      pages = ["free", "speculative", "inactive", "purgeable"].map((name) =>
        Number(stdout.match(new RegExp(`^Pages ${name}:\\s+(\\d+)`, "mu"))?.[1]),
      );
    if (!pageSize || !pages.every(Number.isFinite))
      throw Error("cannot read macOS available memory from vm_stat");
    return pages.reduce((sum, count) => sum + count, 0) * pageSize;
  }
  return os.freemem();
}
/** A lease can retire after directory enumeration: release deliberately does
 * not wait behind admission. Only absence is benign; malformed live state or
 * permissions must still prevent over-admission. */
export async function readLiveMemoryLease(file, { read = readFile, remove = unlink, isAlive = alive } = {}) {
  const missing = (error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  };
  const bytes = await read(file).catch(missing);
  if (bytes === null) return null;
  const record = JSON.parse(bytes);
  if (record.abi !== "host-memory-lease/1" || !Number.isSafeInteger(record.bytes) || record.bytes < 0)
    throw Error("invalid host memory lease");
  if (!(await isAlive(record.owner))) {
    await remove(file).catch(missing);
    return null;
  }
  return record;
}
export async function acquireHostMemory({
  requestedBytes,
  minimumBytes = Math.min(requestedBytes, GiB),
  purpose = "build",
  scope,
  directory = hostResourceDirectory(),
  capacityBytes = process.env.AIRI_DOCS_MEMORY_BYTES === undefined
    ? os.totalmem()
    : Number(process.env.AIRI_DOCS_MEMORY_BYTES),
  maximumSafetyBytes = 8 * GiB,
  safetyBytes = Math.min(maximumSafetyBytes, Math.floor(os.totalmem() * 0.1)),
  available = availableMemory,
  reclaim,
  waitForReclaim = true,
  waitForHeadroom = false,
  signal,
} = {}) {
  if (
    ![requestedBytes, minimumBytes, capacityBytes].every((n) => Number.isSafeInteger(n) && n > 0) ||
    minimumBytes > requestedBytes
  )
    throw Error("invalid host memory request");
  signal?.throwIfAborted();
  directory = path.resolve(directory);
  await mkdir(directory, { recursive: true });
  if ((await realpath(directory)) !== directory) throw Error("redirected host resource directory");
  const leases = path.join(directory, "memory");
  await mkdir(leases, { recursive: true });
  if ((await realpath(leases)) !== leases) throw Error("redirected memory lease directory");
  const id = randomUUID(),
    file = path.join(leases, id + ".json"),
    owner = await processIdentity();
  let bytes = 0,
    closed = false,
    updates = Promise.resolve(),
    releasing;
  let stopPressure,
    observed,
    peakRssBytes = 0;
  const closing = new AbortController();
  if (reclaim !== undefined && typeof reclaim !== "function") throw Error("invalid memory reclaimer");
  // Only this process writes this UUID's record. Keep resize, sampling,
  // cooperative reclamation and retirement in one local mutation order.
  const serialize = (operation, requestSignal) => {
    if (requestSignal?.aborted) return Promise.reject(requestSignal.reason);
    let started = false,
      abort;
    const result = updates.then(() => {
      requestSignal?.throwIfAborted();
      started = true;
      return operation();
    });
    updates = result.then(
      () => {},
      () => {},
    );
    if (!requestSignal) return result;
    const cancelled = new Promise((resolve, reject) => {
      abort = () => {
        if (!started) reject(requestSignal.reason);
      };
      requestSignal.addEventListener("abort", abort, { once: true });
    });
    return Promise.race([result, cancelled]).finally(() => requestSignal.removeEventListener("abort", abort));
  };
  async function admit(wanted, { minimum = Math.min(wanted, minimumBytes), signal: requestSignal } = {}) {
    if (
      closed ||
      !Number.isSafeInteger(wanted) ||
      wanted < 0 ||
      !Number.isSafeInteger(minimum) ||
      minimum < 0 ||
      minimum > wanted
    )
      throw Error("invalid memory lease resize");
    const activeSignal = requestSignal ? AbortSignal.any([requestSignal, closing.signal]) : closing.signal;
    activeSignal.throwIfAborted();
    // Sampling publishes observations separately. Retaining this same UUID's
    // grant changes neither admission nor its durable ownership record.
    if (wanted === bytes) return bytes;
    const maximum = Math.min(capacityBytes, os.totalmem() - safetyBytes);
    if (minimum > bytes && minimum > maximum)
      throw Object.assign(
        Error(
          `host memory request needs ${minimum} bytes; capacity after the safety reserve is ${maximum} bytes`,
        ),
        { code: "HOST_MEMORY_CAPACITY", minimumBytes: minimum, capacityBytes: maximum },
      );
    // Physical headroom is an observation, not a shared reservation counter.
    // Each owner serializes its own UUID lease; globally locking independent
    // observations cannot reserve RAM before the later actual allocations.
    let granted, physicalAvailableBytes, residentBytes;
    if (wanted <= bytes) granted = wanted;
    else {
      // Other processes already contribute to MemAvailable. Scheduling
      // envelopes are not resident pages and cannot be subtracted twice.
      residentBytes =
        process.memoryUsage().rss + (observed?.descendantPssBytes ?? observed?.descendantRssBytes ?? 0);
      physicalAvailableBytes = await available();
      const headroom = Math.max(0, physicalAvailableBytes + residentBytes - safetyBytes);
      activeSignal.throwIfAborted();
      granted = Math.max(bytes, Math.min(wanted, capacityBytes, headroom));
    }
    if (granted >= minimum) {
      await save(file, {
        abi: "host-memory-lease/1",
        id,
        owner,
        purpose,
        scope,
        bytes: granted,
        capacityBytes,
        configuredCapacityBytes: capacityBytes,
        updatedAt: new Date().toISOString(),
        reclaimable: Boolean(reclaim),
        ...(observed ? { observed, peakRssBytes } : {}),
        metricsScope: "owner process and sampled descendant processes; RSS is not a lease limit",
      });
      bytes = granted;
      return granted;
    }
    // This inventory informs diagnostics and cooperative reclaim only. It
    // never enters the physical-headroom decision above, so a successful
    // admission need not enumerate every other owner's metadata.
    let reserved = 0;
    const reclaimableIds = [];
    for (const name of await readdir(leases)) {
      activeSignal.throwIfAborted();
      if (!name.endsWith(".json")) continue;
      const otherFile = path.join(leases, name);
      if (otherFile === file) continue;
      const record = await readLiveMemoryLease(otherFile);
      if (!record) continue;
      reserved += record.bytes;
      if (record.reclaimable && record.bytes > 0) reclaimableIds.push(record.id);
    }
    activeSignal.throwIfAborted();
    if (closed) throw Error("invalid memory lease resize");
    const darwinPressureLevel =
      process.platform === "darwin"
        ? await execute("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], {
            encoding: "utf8",
          })
            .then(({ stdout }) => Number(stdout.trim()))
            .catch(() => null)
        : undefined;
    throw Object.assign(Error("insufficient host memory headroom after the safety reserve"), {
      code: "HOST_MEMORY_BUSY",
      requestedBytes: wanted,
      capacityBytes,
      availableBytes: granted,
      reservedBytes: reserved,
      reclaimableIds,
      details: {
        requestedBytes: wanted,
        minimumBytes: minimum,
        availableBytes: granted,
        physicalAvailableBytes,
        residentBytes,
        safetyBytes,
        reservedBytes: reserved,
        ...(darwinPressureLevel === undefined ? {} : { darwinPressureLevel }),
      },
    });
  }
  const resize = (wanted, options = {}) =>
    serialize(async () => {
      const activeSignal = options.signal
        ? AbortSignal.any([options.signal, closing.signal])
        : closing.signal;
      const wait = options.waitForHeadroom ?? waitForHeadroom;
      let observation,
        nextReclaim = 0,
        reclaimUntil = 0,
        completed = false;
      try {
        while (true) {
          try {
            const granted = await admit(wanted, options);
            completed = true;
            return granted;
          } catch (error) {
            if (error.code !== "HOST_MEMORY_BUSY") throw error;
            const now = Date.now();
            activeSignal.throwIfAborted();
            if (error.reclaimableIds.length && now >= nextReclaim) {
              const { requestMemoryReclaim } = await import("./memory-pressure.mjs");
              const neededBytes = error.details.minimumBytes - error.availableBytes;
              if (await requestMemoryReclaim(directory, error.reclaimableIds, neededBytes))
                reclaimUntil ||= now + 2000;
              nextReclaim = now + 10000;
            }
            if (!wait && (options.waitForReclaim === false || now >= reclaimUntil)) throw error;
            if (!observation) {
              observation = task("等待构建内存", { kind: "wait", capability: "waiting", object: scope });
              const { physicalAvailableBytes, minimumBytes, safetyBytes } = error.details;
              const gib = (bytes) => (bytes / GiB).toFixed(1);
              observation.update({
                state: "waiting",
                waitingReason: `可用 ${gib(physicalAvailableBytes)} GiB，预留 ${gib(safetyBytes)} GiB，本阶段需 ${gib(minimumBytes)} GiB`,
              });
            }
            await delay(wait ? 1000 : 200, undefined, { signal: activeSignal });
          }
        }
      } finally {
        observation?.end(completed ? "success" : activeSignal.aborted ? "cancelled" : "failed");
      }
    }, options.signal);
  const releaseLease = () => {
    if (releasing) return releasing;
    closed = true;
    closing.abort(Error("memory lease released"));
    return (releasing = (async () => {
      // The timer can be awaiting its own queued mutation. Stop it before
      // entering the release mutation, then retire after all earlier writes.
      let pressureFailure;
      try {
        await stopPressure?.();
      } catch (error) {
        pressureFailure = error;
      }
      await serialize(async () => {
        let finalRecord;
        try {
          finalRecord = await readFile(file, "utf8")
            .then(JSON.parse)
            .catch((error) => {
              if (error.code === "ENOENT") return null;
              throw error;
            });
        } finally {
          await unlink(file).catch((error) => {
            if (error.code !== "ENOENT") throw error;
          });
          bytes = 0;
        }
        if (finalRecord) {
          try {
            const { recordMemoryUsage } = await import("./memory-pressure.mjs");
            await recordMemoryUsage(directory, {
              ...finalRecord,
              endedAt: new Date().toISOString(),
              observed: observed ?? {
                at: new Date().toISOString(),
                ...process.memoryUsage(),
                kernelMaxRssBytes: process.resourceUsage().maxRSS * 1024,
              },
            });
          } catch (error) {
            console.warn("[resources] memory history deferred: " + error.message);
          }
        }
      });
      if (pressureFailure) throw pressureFailure;
    })());
  };
  try {
    await resize(requestedBytes, { signal, waitForReclaim });
    signal?.throwIfAborted();
    const { attachMemoryReclaimer, processMemorySample } = await import("./memory-pressure.mjs");
    stopPressure = await attachMemoryReclaimer({
      directory,
      id,
      available,
      physicalFloor: safetyBytes,
      handle: reclaim
        ? (request) =>
            serialize(async () => {
              if (closed) return false;
              return reclaim({
                ...request,
                resize: async (remaining) => {
                  if (!Number.isSafeInteger(remaining) || remaining < 0 || remaining > bytes)
                    throw Error("reclaimer may only release its own reservation");
                  return admit(remaining, { minimum: 0 });
                },
              });
            })
        : undefined,
      sample: async () => {
        if (closed) return;
        const sample = await processMemorySample();
        await serialize(async () => {
          if (closed) return;
          const value = JSON.parse(await readFile(file, "utf8"));
          if (closed) return;
          observed = sample;
          peakRssBytes = Math.max(peakRssBytes, sample.rss);
          await save(file, { ...value, observed, peakRssBytes });
        });
      },
    });
    signal?.throwIfAborted();
  } catch (error) {
    await releaseLease();
    throw error;
  }
  return {
    id,
    file,
    get bytes() {
      return bytes;
    },
    resize,
    release: releaseLease,
  };
}

export function capResourcePlan(plan, memoryBytes) {
  const workers = Math.max(1, Math.min(plan.workers, Math.floor(memoryBytes / (512 * 2 ** 20))));
  return {
    ...plan,
    memoryBytes,
    workers,
    compression: Math.min(plan.compression, workers),
    io: Math.min(plan.io, Math.max(1, workers * 2)),
    retainedWorkerBytes: Math.min(plan.retainedWorkerBytes, Math.floor(memoryBytes / workers)),
    ...(plan.retainedLargeWorkerBytes
      ? { retainedLargeWorkerBytes: Math.min(plan.retainedLargeWorkerBytes, memoryBytes) }
      : {}),
  };
}
