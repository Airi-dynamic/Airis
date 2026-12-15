/** Execution-only host/cgroup detection. No configuration or task scheduling. */
import os from "node:os";
import { readFileSync } from "node:fs";
import path from "node:path";
function read(file) {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}
export function detectHardware() {
  let cpu = os.availableParallelism?.() ?? os.cpus().length;
  let memory = os.totalmem();
  if (process.platform === "linux") {
    const group = /^0::([^\n]*)/m.exec(read("/proc/self/cgroup"))?.[1];
    if (group && !group.split("/").includes("..")) {
      let directory = path.join("/sys/fs/cgroup", group);
      while (directory.startsWith("/sys/fs/cgroup")) {
        const [quota, period] = read(path.join(directory, "cpu.max")).split(/\s+/).map(Number);
        if (quota > 0 && period > 0) cpu = Math.min(cpu, quota / period);
        const limit = Number(read(path.join(directory, "memory.max")));
        if (limit > 0) memory = Math.min(memory, limit);
        if (directory === "/sys/fs/cgroup") break;
        directory = path.dirname(directory);
      }
    }
    const [quota, period] = read("/sys/fs/cgroup/cpu.max").split(/\s+/).map(Number);
    const q1 = Number(read("/sys/fs/cgroup/cpu/cpu.cfs_quota_us"));
    const p1 = Number(read("/sys/fs/cgroup/cpu/cpu.cfs_period_us"));
    if (quota > 0 && period > 0) cpu = Math.min(cpu, quota / period);
    if (q1 > 0 && p1 > 0) cpu = Math.min(cpu, q1 / p1);
    for (const file of ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"]) {
      const n = Number(read(file));
      if (n > 0) memory = Math.min(memory, n);
    }
  }
  const physical = new Set(),
    allowed = new Set();
  for (const range of (/^Cpus_allowed_list:\s*([^\n]+)/m.exec(read("/proc/self/status"))?.[1] ?? "").split(
    ",",
  )) {
    if (!range) continue;
    const [start, end = start] = range.split("-").map(Number);
    for (let i = start; i <= end; i++) allowed.add(i);
  }
  for (const section of read("/proc/cpuinfo").split(/\n\n/)) {
    const processor = Number(/^processor\s*:\s*(\d+)/m.exec(section)?.[1]);
    if (allowed.size && !allowed.has(processor)) continue;
    const socket = /^physical id\s*:\s*(\d+)/m.exec(section)?.[1];
    const core = /^core id\s*:\s*(\d+)/m.exec(section)?.[1];
    if (socket !== undefined && core !== undefined) physical.add(`${socket}:${core}`);
  }
  return {
    cpu: Math.max(1, Math.floor(cpu)),
    physical: Math.max(1, Math.min(Math.floor(cpu), physical.size || Math.ceil(cpu / 2))),
    memoryBytes: memory,
  };
}
