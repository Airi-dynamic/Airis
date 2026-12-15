/**
 * Volume and memory health from /proc and /sys only. A hung filesystem is
 * judged without touching it: statfs and directory reads are issued only for
 * volumes that look healthy, so the observer never joins the D-state queue.
 */
import path from "node:path";
import { readFile, readdir, statfs } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { absent } from "./space-util.mjs";

const LOG_LAG_BLOCKS = 50_000;
const PAGE = 4096;

export async function readMounts({ proc = "/proc" } = {}) {
  const text = await readFile(path.join(proc, "mounts"), "utf8");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [device, mount, type] = line.split(" ").map((field) => field.replace(/\\040/gu, " "));
      return { device, mount, type };
    });
}

/** Longest mount prefix; overlapping bind mounts resolve to the innermost one. */
export function mountOf(mounts, file) {
  let best = null;
  for (const entry of mounts)
    if (
      (file === entry.mount || file.startsWith(entry.mount === "/" ? "/" : entry.mount + "/")) &&
      (!best || entry.mount.length > best.mount.length)
    )
      best = entry;
  return best;
}

export async function readMemory({ proc = "/proc" } = {}) {
  const info = Object.fromEntries(
    (await readFile(path.join(proc, "meminfo"), "utf8"))
      .split("\n")
      .map((line) => /^(\w+):\s+(\d+)/u.exec(line))
      .filter(Boolean)
      .map((m) => [m[1], Number(m[2]) * 1024]),
  );
  const vm = Object.fromEntries(
    (await readFile(path.join(proc, "vmstat"), "utf8"))
      .split("\n")
      .map((line) => line.split(" "))
      .filter((f) => f.length === 2)
      .map(([k, v]) => [k, Number(v)]),
  );
  return {
    total: info.MemTotal,
    available: info.MemAvailable,
    dirty: info.Dirty,
    writeback: info.Writeback,
    shmem: info.Shmem,
    dirtyThreshold: vm.nr_dirty_threshold != null ? vm.nr_dirty_threshold * PAGE : null,
  };
}

const lsn = (text) => {
  const m = /^(\d+):(\d+)/u.exec(text.trim());
  return m ? { cycle: Number(m[1]), block: Number(m[2]) } : null;
};

/** Kernel-side counters for one block device; never touches the filesystem. */
export async function readDevice(device, { sys = "/sys" } = {}) {
  const name = path.basename(device);
  const read = (file) => readFile(path.join(sys, file), "utf8").catch(absent(null));
  const stat = await read(`class/block/${name}/stat`);
  const inflight = await read(`class/block/${name}/inflight`);
  const head = await read(`fs/xfs/${name}/log/log_head_lsn`),
    tail = await read(`fs/xfs/${name}/log/log_tail_lsn`);
  const fields = stat?.trim().split(/\s+/u).map(Number);
  let logLag = null;
  const h = head && lsn(head),
    t = tail && lsn(tail);
  if (h && t) logLag = h.cycle === t.cycle ? h.block - t.block : h.cycle > t.cycle ? Infinity : 0;
  return {
    name,
    writeSectors: fields ? fields[6] : null,
    inflight: inflight
      ? inflight
          .trim()
          .split(/\s+/u)
          .map(Number)
          .reduce((a, b) => a + b, 0)
      : null,
    logLag,
  };
}

/** Comm/state of every task, including kernel threads such as xfsaild/<dev>. */
export async function readTaskStates({ proc = "/proc" } = {}) {
  const tasks = [];
  for (const pid of await readdir(proc)) {
    if (!/^\d+$/u.test(pid)) continue;
    const stat = await readFile(path.join(proc, pid, "stat"), "utf8").catch(() => null);
    if (!stat) continue;
    const open = stat.indexOf("("),
      close = stat.lastIndexOf(")");
    tasks.push({ pid: Number(pid), comm: stat.slice(open + 1, close), state: stat[close + 2] });
  }
  return tasks;
}

/**
 * Sample several times so a transiently busy log worker is not mistaken for a
 * hung one. `xfsaild/<dev>` in D state while the log tail lags far behind the
 * head is a sign of stalled log progress.
 */
export async function sampleVolumes(
  mounts,
  { proc = "/proc", sys = "/sys", samples = 3, interval = 300 } = {},
) {
  const devices = [...new Set(mounts.filter((m) => m.device.startsWith("/dev/")).map((m) => m.device))];
  const readings = [];
  for (let i = 0; i < samples; i++) {
    if (i) await delay(interval);
    const tasks = await readTaskStates({ proc });
    const blocked = new Map(tasks.filter((t) => t.state === "D").map((t) => [t.comm, t]));
    readings.push({
      devices: Object.fromEntries(
        await Promise.all(
          devices.map(async (device) => [
            device,
            {
              ...(await readDevice(device, { sys })),
              logWorkerBlocked: blocked.has("xfsaild/" + path.basename(device)),
            },
          ]),
        ),
      ),
      blockedTasks: tasks.filter((t) => t.state === "D").map((t) => t.pid),
    });
  }
  const result = {};
  for (const device of devices) {
    const series = readings.map((r) => r.devices[device]);
    const blockedCount = series.filter((s) => s.logWorkerBlocked).length;
    const lag = Math.max(...series.map((s) => s.logLag ?? 0));
    const written = series.at(-1).writeSectors - series[0].writeSectors;
    const hung = blockedCount >= Math.ceil(samples / 2) && lag > LOG_LAG_BLOCKS;
    result[device] = {
      device,
      name: series[0].name,
      logLag: lag,
      logWorkerBlocked: blockedCount,
      writtenSectors: written,
      inflight: series.at(-1).inflight,
      health: hung ? "hung" : "healthy",
      reason: hung ? `XFS 日志线程 xfsaild/${series[0].name} 阻塞，日志尾落后 ${lag} 块` : null,
    };
  }
  return { devices: result, blockedTasks: [...new Set(readings.flatMap((r) => r.blockedTasks))] };
}

/** Free space only for volumes that are not known to be hung. */
export async function volumeSpace(mount, health) {
  if (health && health !== "healthy") return null;
  const info = await statfs(mount);
  return { total: info.blocks * info.bsize, available: info.bavail * info.bsize, inodesFree: info.ffree };
}

/**
 * Quarantine survives transient recovery for half an hour; writes to a data
 * volume resume only after it has stayed healthy that long.
 */
export function updateQuarantine(previous = {}, devices, now = Date.now(), { settle = 30 * 60e3 } = {}) {
  const next = {};
  for (const [device, state] of Object.entries(devices)) {
    const prior = previous[device];
    if (state.health !== "healthy")
      next[device] = { since: prior?.since ?? now, reason: state.reason, lastBad: now };
    else if (prior && now - prior.lastBad < settle) next[device] = { ...prior, recovering: true };
  }
  return next;
}
