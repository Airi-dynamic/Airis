/** Reader/maintenance exclusion is a storage capability. It must not import
 * output history, resource scheduling or presentation implementations. */
import path from "node:path";
import os from "node:os";
import { randomUUID, createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync, mkdirSync, writeFileSync, renameSync, unlinkSync, rmdirSync } from "node:fs";
import { readFile, writeFile, mkdir, rename, unlink, readdir, lstat, realpath } from "node:fs/promises";
import { admitSemanticWrite as admitObservedWrite } from "../storage-observation.mjs";
export const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const beneath = (base, file) => file === base || file.startsWith(base + path.sep);
export async function save(file, value, admit = admitObservedWrite) {
  const bytes = JSON.stringify(value);
  // Context/checkpoint manifests can be large even when every payload is a
  // cached read. Protect their publication just like new CAS bytes.
  await admit(file, Buffer.byteLength(bytes));
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = file + "." + process.pid + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, bytes);
    await rename(tmp, file);
  } finally {
    await unlink(tmp).catch((e) => {
      if (e.code !== "ENOENT") throw e;
    });
  }
}
export async function processIdentity(pid = process.pid) {
  if (!Number.isInteger(pid) || pid <= 0) throw new TypeError("process identity requires a positive PID");
  if (process.platform !== "linux") {
    // Without /proc's creation tick, conservatively retain a lease for every
    // live PID. PID reuse can delay reclamation, but must never permit removal
    // of a live owner's lease. Signal 0 probes existence without sending one.
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return null;
      if (error.code !== "EPERM") throw error;
    }
    return { pid, start: "0", host: os.hostname() };
  }
  try {
    const s = await readFile("/proc/" + pid + "/stat", "utf8");
    return { pid, start: s.slice(s.lastIndexOf(")") + 2).split(" ")[19], host: os.hostname() };
  } catch (e) {
    if (process.platform === "linux" && e.code === "ENOENT") return null;
    throw e;
  }
}
export async function alive(owner) {
  if (!owner || owner.host !== os.hostname()) return true;
  const now = await processIdentity(owner.pid);
  return !!now && (process.platform !== "linux" || now.start === owner.start);
}
export async function exact(file) {
  if ((await realpath(file)) !== path.resolve(file)) throw Error("redirected maintenance root: " + file);
}
/** Admission may join a verified live owner without imposing a duration on
 * its work. Unknown ownership retains the existing finite verification gap. */
export async function acquireLifecycleGate(
  gate,
  { waitMs = 0, waitForOwner = false, signal, cooperative = false } = {},
) {
  const deadline = Date.now() + Math.max(waitMs, 250);
  signal?.throwIfAborted();
  const owner = await processIdentity();
  let verificationDeadline = deadline,
    unverifiedGeneration;
  const verifiable = (record) =>
    record?.abi === "disk-exclusive-owner/1" &&
    Number.isInteger(record.owner?.pid) &&
    record.owner.pid > 0 &&
    typeof record.owner.start === "string" &&
    /^\d+$/u.test(record.owner.start) &&
    typeof record.owner.host === "string" &&
    record.owner.host.length > 0 &&
    (!waitForOwner || record.owner.host === os.hostname());
  const pause = async () => {
    try {
      await delay(10, undefined, { signal });
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    }
  };
  for (;;) {
    signal?.throwIfAborted();
    let claimed = false,
      conflict;
    try {
      mkdirSync(gate);
      claimed = true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      conflict = error;
    }
    if (claimed) {
      const id = randomUUID(),
        file = path.join(gate, "owner.json"),
        pendingFile = path.join(gate, "owner-" + id + ".tmp");
      let releasing;
      const release = () =>
        (releasing ??= (async () => {
          const record = JSON.parse(await readFile(file, "utf8"));
          if (record.id !== id || record.owner.pid !== owner.pid || record.owner.start !== owner.start)
            throw Error("gate ownership changed");
          // Do not yield after removing the ownership record. A normal
          // cancellation must not kill the owner in an empty-gate interval.
          unlinkSync(file);
          rmdirSync(gate);
        })());
      try {
        // Other processes can inspect this directory during a synchronous
        // write too. Publish the complete owner atomically; the missing-record
        // interval is handled by the same gate acquisition path below.
        // Content admission is intentionally outside this gate: recursively
        // admitting its own ownership metadata would need this same lock.
        // Hard-crash damage remains fail-closed, never age-reclaimed.
        writeFileSync(
          pendingFile,
          JSON.stringify({
            abi: "disk-exclusive-owner/1",
            id,
            owner,
            ...(cooperative ? { cooperative: true } : {}),
          }),
          {
            flag: "wx",
          },
        );
        renameSync(pendingFile, file);
      } catch (error) {
        // Only our atomic mkdir grants cleanup. A failed publication must not
        // leave an empty, permanently unverifiable gate owned by this process.
        if (error.code === "EEXIST") throw error;
        try {
          unlinkSync(pendingFile);
        } catch (cause) {
          if (cause.code !== "ENOENT") throw cause;
        }
        try {
          unlinkSync(file);
        } catch (cause) {
          if (cause.code !== "ENOENT") throw cause;
        }
        rmdirSync(gate);
        throw error;
      }
      if (signal?.aborted) {
        await release();
        signal.throwIfAborted();
      }
      return release;
    }
    const file = path.join(gate, "owner.json");
    let record;
    let reclaimed = false;
    try {
      await exact(gate);
      await exact(file);
      record = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const present = await lstat(gate, { bigint: true }).catch((cause) => {
        if (cause.code === "ENOENT") return null;
        throw cause;
      });
      if (!present) continue;
      // An owner unlinks its record before removing the directory; the next
      // owner creates a fresh directory before publishing its record. Under
      // contention those publication gaps can span our observations. A new
      // directory is a new verification gap, not an old unknown owner timing
      // out. An unchanged unverifiable gate retains its finite deadline.
      const generation = `${present.dev}:${present.ino}:${present.birthtimeNs}`;
      if (waitForOwner && generation !== unverifiedGeneration)
        verificationDeadline = Date.now() + Math.max(waitMs, 250);
      unverifiedGeneration = generation;
      if (Date.now() >= (waitForOwner ? verificationDeadline : deadline))
        throw Error("maintenance/admission gate is active", { cause: error });
      await pause();
      continue;
    }
    if (!verifiable(record)) throw Error("maintenance/admission gate is unverifiable", { cause: conflict });
    if (await alive(record.owner)) {
      if (!waitForOwner && (!waitMs || Date.now() >= deadline))
        throw Error("maintenance/admission gate is active", { cause: conflict });
      verificationDeadline = Date.now() + Math.max(waitMs, 250);
      await pause();
      continue;
    }
    // Reclaim only a verified dead process. A new live owner is a fresh wait,
    // not evidence that its reservation can be removed by the old contender.
    const reclaim = path.join(gate, "reclaim");
    try {
      await mkdir(reclaim);
    } catch (error) {
      if (
        !["EEXIST", "ENOENT"].includes(error.code) ||
        Date.now() >= (waitForOwner ? verificationDeadline : deadline)
      )
        throw error;
      await pause();
      continue;
    }
    try {
      await exact(file);
      const current = JSON.parse(await readFile(file, "utf8"));
      if (!verifiable(current)) throw Error("gate ownership is unverifiable", { cause: conflict });
      if (await alive(current.owner)) {
        if (waitForOwner) continue;
        throw Error("gate ownership changed during reclamation", { cause: conflict });
      }
      signal?.throwIfAborted();
      unlinkSync(file);
      rmdirSync(reclaim);
      reclaimed = true;
      rmdirSync(gate);
    } finally {
      if (!reclaimed) rmdirSync(reclaim);
    }
  }
}

// A borrower holds the same process-owned disk lease. The function itself is
// the capability; it is never serialized or accepted from another host.
const readerLeases = new WeakMap();
function holdReader(lease) {
  lease.holders++;
  let released;
  const release = () => {
    if (!readerLeases.delete(release)) return released;
    lease.holders--;
    return (released = lease.holders
      ? Promise.resolve()
      : unlink(lease.file).catch((error) => {
          if (error.code !== "ENOENT") throw error;
        }));
  };
  readerLeases.set(release, lease);
  return release;
}

// A foreground waiter can ask a cooperative collector to stop at its next
// safe point. This grants no lease: admission still goes through both gate
// checks. A stale hint after a crash can at worst defer one maintenance pass.
const demand = (cache) => path.join(cache, "disk-maintenance-demand");
export async function requestMaintenanceYield(cache) {
  const gate = path.join(cache, "disk-maintenance");
  try {
    const record = JSON.parse(await readFile(path.join(gate, "owner.json"), "utf8"));
    if (
      record.abi !== "disk-exclusive-owner/1" ||
      !record.cooperative ||
      record.owner?.host !== os.hostname() ||
      record.owner.pid === process.pid ||
      !(await alive(record.owner))
    )
      return false;
    await mkdir(demand(cache)).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export async function acquireReader(cache, { waitMs = 0, signal, borrow, ...details } = {}) {
  if (borrow !== undefined) {
    signal?.throwIfAborted();
    cache = await realpath(cache);
    signal?.throwIfAborted();
    const lease = readerLeases.get(borrow);
    if (!lease || lease.cache !== cache) throw Error("reader lease is not active for this cache");
    return holdReader(lease);
  }
  const deadline = Date.now() + waitMs;
  let retriedTransition = false;
  for (;;) {
    signal?.throwIfAborted();
    try {
      return await acquireReaderOnce(cache, details);
    } catch (error) {
      if (error.code !== "CACHE_MAINTENANCE_BUSY") throw error;
      const yielding = await requestMaintenanceYield(cache);
      // The claimant can observe mkdir before owner publication, or catch the
      // owner unlink just before release. Retry that handoff once even for
      // non-waiting consumers. A live cooperative owner continues to yield.
      if (!yielding && Date.now() >= deadline) {
        if (retriedTransition) throw error;
        retriedTransition = true;
      }
      await delay(yielding ? 25 : Math.min(50, Math.max(10, deadline - Date.now())), undefined, { signal });
    }
  }
}
async function acquireReaderOnce(cache, details) {
  cache = await realpath(cache);
  const directory = path.join(cache, "disk-leases"),
    gate = path.join(cache, "disk-maintenance");
  await mkdir(directory, { recursive: true });
  await exact(directory);
  const owner = await processIdentity(),
    file = path.join(directory, process.pid + "-" + randomUUID() + ".json");
  if (
    await lstat(gate).catch((e) => {
      if (e.code !== "ENOENT") throw e;
      return null;
    })
  )
    throw Object.assign(Error("cache maintenance in progress; retry"), { code: "CACHE_MAINTENANCE_BUSY" });
  await writeFile(file, JSON.stringify({ abi: "cache-reader-lease/1", owner, ...details }), { flag: "wx" });
  if (
    await lstat(gate).catch((e) => {
      if (e.code !== "ENOENT") throw e;
      return null;
    })
  ) {
    await unlink(file);
    throw Object.assign(Error("cache maintenance in progress; retry"), { code: "CACHE_MAINTENANCE_BUSY" });
  }
  return holdReader({ cache, file, holders: 0 });
}
/** Read-only scheduling hint using the existing reader records. It grants no
 * deletion authority: maintenance still acquires and validates its own gate. */
export async function activeReaderLease(cache) {
  cache = await realpath(cache).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!cache) return null;
  const directory = path.join(cache, "disk-leases");
  for (const name of await readdir(directory).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  })) {
    const file = path.join(directory, name),
      bytes = await readFile(file, "utf8").catch((error) => {
        // A foreground owner may release while this scheduling hint is read.
        if (error.code === "ENOENT") return null;
        throw error;
      });
    if (bytes === null) continue;
    let record;
    try {
      record = JSON.parse(bytes);
    } catch (error) {
      if (error instanceof SyntaxError) return name;
      throw error;
    }
    if (record.abi !== "cache-reader-lease/1" || (await alive(record.owner))) return name;
  }
  return null;
}

export async function acquireMaintenance(cache, { cooperative = false } = {}) {
  cache = await realpath(cache);
  const gate = path.join(cache, "disk-maintenance");
  const release = await acquireLifecycleGate(gate, { cooperative });
  try {
    for (const name of await readdir(path.join(cache, "disk-leases")).catch((e) => {
      if (e.code === "ENOENT") return [];
      throw e;
    })) {
      const file = path.join(cache, "disk-leases", name);
      await exact(file);
      const record = JSON.parse(await readFile(file, "utf8"));
      if (record.abi !== "cache-reader-lease/1" || (await alive(record.owner)))
        throw Error("active/unverifiable reader lease: " + name);
      await unlink(file);
    }
  } catch (e) {
    await release();
    throw e;
  }
  if (!cooperative) return release;
  const marker = demand(cache);
  let next = 0,
    released;
  const cleanup = async () => {
    try {
      rmdirSync(marker);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    } finally {
      await release();
    }
  };
  const finish = () => (released ??= cleanup());
  finish.checkpoint = () => {
    const now = performance.now();
    if (now < next) return;
    next = now + 25;
    if (existsSync(marker))
      throw Object.assign(Error("foreground reader requested maintenance handoff"), {
        code: "RETIREMENT_DEFERRED",
      });
  };
  return finish;
}
