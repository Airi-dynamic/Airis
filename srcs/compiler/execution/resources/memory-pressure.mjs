/** Cooperative reclamation: only the owning process can release its idle state. */
import path from "node:path";
import { readFile, readdir, unlink, realpath } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { save, sha, acquireLifecycleGate } from "../../storage/cache/disk-lifecycle.mjs";
import { makeHistoryDirectory } from "../../storage/proofs/durable-history.mjs";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const absent = (error) => {
  if (error.code === "ENOENT") return null;
  throw error;
};
export async function requestMemoryReclaim(directory, ids, neededBytes) {
  const root = path.join(directory, "memory-pressure");
  ids = [...new Set(ids)].filter((id) => uuid.test(id));
  if (!ids.length) return false;
  await makeHistoryDirectory(root);
  await Promise.all(
    ids.map((id) =>
      save(path.join(root, id + ".json"), {
        version: 1,
        id,
        nonce: randomUUID(),
        neededBytes,
        requestedAt: Date.now(),
        expiresAt: Date.now() + 10000,
      }),
    ),
  );
  return true;
}
export async function processMemorySample() {
  const sample = {
    at: new Date().toISOString(),
    ...process.memoryUsage(),
    pssBytes: null,
    kernelMaxRssBytes: process.resourceUsage().maxRSS * 1024,
    descendantRssBytes: 0,
    descendantPssBytes: 0,
    descendants: 0,
    complete: true,
  };
  if (process.platform !== "linux") return sample;
  const own = await readFile("/proc/self/smaps_rollup", "utf8").catch(() => null);
  if (own) sample.pssBytes = Number(own.match(/^Pss:\s*(\d+)/m)?.[1] ?? 0) * 1024;
  const identity = async (pid) => {
    const text = await readFile("/proc/" + pid + "/stat", "utf8"),
      fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
    return { start: fields[19], parent: Number(fields[1]), state: fields[0] };
  };
  const pending = [{ pid: process.pid }],
    seen = new Set([process.pid]);
  while (pending.length) {
    const { pid, parent } = pending.pop(),
      before = await identity(pid).catch(() => null);
    if (!before || before.state === "Z" || (parent !== undefined && before.parent !== parent)) {
      sample.complete = false;
      continue;
    }
    // A process spawned by a worker thread belongs to that TID's children
    // list. Looking only at the group leader misses those browser trees.
    const tasks = await readdir("/proc/" + pid + "/task").catch(() => null);
    if (!tasks) {
      sample.complete = false;
      continue;
    }
    const lists = await Promise.all(
      tasks.map((task) => readFile("/proc/" + pid + "/task/" + task + "/children", "utf8").catch(() => null)),
    );
    const [status, pss] =
      pid === process.pid
        ? []
        : await Promise.all([
            readFile("/proc/" + pid + "/status", "utf8").catch(() => null),
            readFile("/proc/" + pid + "/smaps_rollup", "utf8").catch(() => null),
          ]);
    const after = await identity(pid).catch(() => null);
    if (!after || after.start !== before.start || after.parent !== before.parent) {
      sample.complete = false;
      continue;
    }
    if (pid !== process.pid) {
      if (!status) {
        sample.complete = false;
        continue;
      }
      sample.descendants++;
      sample.descendantRssBytes += Number(status.match(/^VmRSS:\s*(\d+)/m)?.[1] ?? 0) * 1024;
      if (pss) sample.descendantPssBytes += Number(pss.match(/^Pss:\s*(\d+)/m)?.[1] ?? 0) * 1024;
      else sample.complete = false;
    }
    for (const raw of lists) {
      if (raw === null) {
        sample.complete = false;
        continue;
      }
      for (const word of raw.trim().split(/\s+/).filter(Boolean)) {
        const child = Number(word);
        if (seen.has(child)) continue;
        if (seen.size > 512) {
          sample.complete = false;
          continue;
        }
        seen.add(child);
        pending.push({ pid: child, parent: pid });
      }
    }
  }
  return sample;
}
export async function attachMemoryReclaimer({ directory, id, handle, sample, available, physicalFloor = 0 }) {
  if (!uuid.test(id)) throw Error("invalid memory reclaimer");
  const root = path.join(directory, "memory-pressure");
  await makeHistoryDirectory(root);
  const file = path.join(root, id + ".json");
  let closed = false,
    pending = null,
    lastSample = 0,
    lastError;
  async function tick() {
    if (closed || pending) return;
    pending = (async () => {
      const request = await readFile(file, "utf8").then(JSON.parse).catch(absent);
      if (request && (request.version !== 1 || request.id !== id || !Number.isFinite(request.expiresAt)))
        throw Error("invalid memory pressure request");
      const physical = Date.now() - lastSample > 5000;
      if (request && request.expiresAt > Date.now() && handle) {
        if (await handle({ ...request, reason: "admission" })) {
          const current = await readFile(file, "utf8").then(JSON.parse).catch(absent);
          if (current?.nonce === request.nonce) await unlink(file);
        }
      } else if (request) await unlink(file);
      if (physical) {
        lastSample = Date.now();
        if (handle && physicalFloor > 0) {
          const availableBytes = await available();
          if (availableBytes < physicalFloor)
            await handle({ reason: "physical-pressure", neededBytes: physicalFloor - availableBytes });
        }
        await sample?.();
      }
    })()
      .catch((error) => {
        if (!closed && lastError !== error.message) {
          lastError = error.message;
          console.warn("[resources] memory pressure: " + error.message);
        }
      })
      .finally(() => {
        pending = null;
      });
    return pending;
  }
  const timer = setInterval(() => void tick(), 500);
  timer.unref();
  return async () => {
    closed = true;
    clearInterval(timer);
    await pending;
    const actual = await realpath(root).catch(absent);
    if (actual === null) return;
    if (actual !== root) throw Error("redirected memory pressure directory");
    await unlink(file).catch(absent);
  };
}
export async function recordMemoryUsage(directory, record) {
  const root = path.join(directory, "memory-history");
  await makeHistoryDirectory(root);
  const key = sha(record.purpose ?? "build"),
    file = path.join(root, key + ".json");
  const release = await acquireLifecycleGate(path.join(root, key + ".lock"), { waitMs: 10000 });
  try {
    const previous = await readFile(file, "utf8").then(JSON.parse).catch(absent);
    if (previous && (previous.version !== 1 || !Array.isArray(previous.records)))
      throw Error("invalid memory history");
    await save(file, {
      version: 1,
      purpose: record.purpose,
      records: [...(previous?.records ?? []).slice(-31), record],
    });
  } finally {
    await release();
  }
}
