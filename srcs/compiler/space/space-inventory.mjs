/**
 * One governance pass over the host: volume health, free-space level, process
 * table, leases, then every scanner. Sizes come from `du` with a time budget
 * and a persistent cache, so a summary stays fast while the sentinel keeps the
 * expensive measurements current in the background.
 */
import path from "node:path";
import os from "node:os";
import { lstat, readFile, readdir, stat } from "node:fs/promises";
import { levelFor, levelRank, loadSpaceConfig, spaceDirectory } from "./space-config.mjs";
import { readLeases } from "./space-leases.mjs";
import {
  readMemory,
  readMounts,
  mountOf,
  sampleVolumes,
  updateQuarantine,
  volumeSpace,
} from "./space-volumes.mjs";
import { scanProcesses } from "./space-processes.mjs";
import {
  scanCommandInputs,
  scanCompilerNamespaces,
  scanDataScopes,
  scanDiagnostics,
  scanDist,
  scanDocSync,
  scanHomeCopies,
  scanProcessCandidates,
  scanReleases,
  scanRepositoryWorkspaces,
  scanSiteCache,
  scanTemporary,
  scanTestScratch,
  scanToolchains,
  temporaryPrefixes,
  thresholds,
} from "./space-classes.mjs";
import { DAY, HOUR, MINUTE, absent, run, writeJson } from "./space-util.mjs";

const SIZE_FRESH = 30 * MINUTE,
  SIZE_STABLE = 6 * HOUR;
const SELF_OUTPUT = /make space|space\.mjs|docs 空间/u;
// Sessions that develop or operate this governance enumerate every object;
// their mentions are inventory, not intent to keep working on something.
const GOVERNANCE_SESSION = /space-sentinel|space-classes\.mjs/u;

/** Bound unix socket paths; a socket inside a directory means a live service. */
async function unixSockets(proc = "/proc") {
  const text = await readFile(path.join(proc, "net/unix"), "utf8").catch(() => "");
  return text
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/u)[7])
    .filter((p) => p?.startsWith("/"));
}

/**
 * `du` sizes keyed by path. A cached size is reused while it is fresh, or
 * while the directory's own mtime is unchanged and the size is not too old;
 * otherwise it is remeasured within the pass budget.
 */
export class SizeCache {
  /**
   * `budget` bounds when new measurements may start. A patient cache (the
   * sentinel) lets each started `du` run to completion so that very large
   * trees are measured eventually; an interactive one stops at the budget.
   */
  constructor(file, { budget = 8e3, now = Date.now(), patient = false } = {}) {
    Object.assign(this, {
      file,
      budget,
      now,
      patient,
      deadline: Date.now() + budget,
      entries: {},
      dirty: false,
      measured: 0,
    });
  }
  async load() {
    this.entries = await readFile(this.file, "utf8")
      .then(JSON.parse)
      .then((v) => v.entries ?? {})
      .catch(() => ({}));
    return this;
  }
  async measure(target, { fresh = false } = {}) {
    const info = await lstat(target).catch(absent());
    if (!info) return null;
    if (!info.isDirectory()) return { bytes: info.size, newest: info.mtimeMs };
    const prior = this.entries[target];
    if (
      !fresh &&
      prior &&
      (this.now - prior.measuredAt < SIZE_FRESH ||
        (prior.stamp === info.mtimeMs && this.now - prior.measuredAt < SIZE_STABLE))
    )
      return prior;
    const remaining = this.deadline - Date.now();
    if (remaining < 500) return prior ? { ...prior, stale: true } : { pending: true };
    const result = await run(
      "ionice",
      ["-c3", "nice", "-n19", "du", "-sxB1", "--time", "--time-style=+%s", target],
      { timeout: this.patient ? 1800e3 : Math.min(remaining, 600e3) },
    );
    // du exits 1 when a few entries vanish or are unreadable; its total is still useful.
    const match = /^(\d+)\t(\d+)\t/u.exec(result.stdout);
    if (!match) return prior ? { ...prior, stale: true } : { pending: true };
    const value = {
      bytes: Number(match[1]),
      newest: Math.max(Number(match[2]) * 1000, info.mtimeMs),
      measuredAt: this.now,
      stamp: info.mtimeMs,
    };
    this.entries[target] = value;
    this.dirty = true;
    this.measured++;
    return value;
  }
  memo(key, stamp, value) {
    this.entries[key] = { stamp, value, measuredAt: this.now };
    this.dirty = true;
  }
  recall(key, stamp) {
    const prior = this.entries[key];
    return prior && prior.stamp === stamp && this.now - prior.measuredAt < DAY ? prior.value : undefined;
  }
  async save() {
    if (!this.dirty) return;
    for (const [key, value] of Object.entries(this.entries))
      if (this.now - value.measuredAt > 7 * DAY) delete this.entries[key];
    await writeJson(this.file, { version: 1, entries: this.entries });
  }
}

/**
 * Agent transcripts touched within the window. A name mentioned there keeps
 * an experiment in place; records produced by this tool itself are ignored.
 */
export async function transcriptIndex(home, now, window) {
  const files = [];
  const visit = async (directory, depth) => {
    for (const dirent of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const file = path.join(directory, dirent.name);
      if (dirent.isDirectory() && depth > 0) await visit(file, depth - 1);
      else if (dirent.isFile() && dirent.name.endsWith(".jsonl")) {
        const info = await stat(file).catch(absent());
        if (info && now - info.mtimeMs < window) files.push({ file, size: info.size });
      }
    }
  };
  const today = new Date(now),
    days = Math.ceil(window / DAY) + 1;
  for (let i = 0; i < days; i++) {
    const day = new Date(today - i * DAY);
    await visit(
      path.join(
        home,
        ".codex/sessions",
        String(day.getFullYear()),
        String(day.getMonth() + 1).padStart(2, "0"),
        String(day.getDate()).padStart(2, "0"),
      ),
      0,
    );
  }
  await visit(path.join(home, ".claude/projects"), 1);
  let text = "",
    budget = 64 * 2 ** 20;
  for (const { file, size } of files.sort((a, b) => a.size - b.size)) {
    if (budget <= 0) break;
    const content = await readFile(file, "utf8").catch(() => "");
    budget -= size;
    if (GOVERNANCE_SESSION.test(content)) continue;
    for (const line of content.split("\n")) if (!SELF_OUTPUT.test(line)) text += line + "\n";
  }
  return text;
}

/** Shared state for scanners and actions; `measure` and `references` are lazy. */
export async function createContext({
  config = loadSpaceConfig(),
  space = spaceDirectory(),
  now = Date.now(),
  budget = 8e3,
  patient = false,
  samples = 3,
  proc = "/proc",
  sys = "/sys",
} = {}) {
  const mounts = await readMounts({ proc });
  // A private command can have a tmpfs checkout over a persistent cache
  // bind mount. Use the filesystem that actually bears cache pressure.
  const cacheRoot = path.join(config.repository, ".cache");
  const relevant = [
    cacheRoot,
    config.home,
    ...config.temporaryRoots,
    ...config.dataRoots,
    ...config.dataScopes,
  ];
  const used = [...new Set(relevant.map((p) => mountOf(mounts, p)).filter(Boolean))];
  const sampled = await sampleVolumes(used, { proc, sys, samples });
  const quarantineFile = path.join(space, "quarantine.json");
  const previous = await readFile(quarantineFile, "utf8")
    .then(JSON.parse)
    .catch(() => ({}));
  const quarantine = updateQuarantine(previous, sampled.devices, now);
  await writeJson(quarantineFile, quarantine);
  const healthy = (file) => {
    const mount = mountOf(mounts, file);
    return Boolean(mount) && !quarantine[mount.device];
  };
  const volumes = [];
  for (const mount of used) {
    const state = sampled.devices[mount.device] ?? { health: "healthy" };
    const usable = !quarantine[mount.device];
    volumes.push({
      mount: mount.mount,
      device: mount.device,
      health: usable ? "healthy" : quarantine[mount.device].recovering ? "recovering" : "hung",
      reason: quarantine[mount.device]?.reason ?? null,
      logLag: state.logLag,
      ...(usable ? await volumeSpace(mount.mount, "healthy").catch(() => ({})) : {}),
    });
  }
  const primary = volumes.find((v) => v.mount === mountOf(mounts, cacheRoot)?.mount);
  const level = levelFor(primary?.available ?? null, config.watermarks),
    rank = levelRank[level];
  let dataRoot = null;
  for (const root of config.dataRoots) {
    const volume = volumes.find((v) => v.mount === mountOf(mounts, root)?.mount);
    if (!volume || volume.health !== "healthy" || (volume.available ?? 0) < config.dataMinimumFree) continue;
    if (!(await lstat(path.dirname(root)).catch(absent()))) continue;
    dataRoot = root;
    break;
  }
  const sizes = await new SizeCache(path.join(space, "sizes.json"), { budget, now, patient }).load();
  let transcripts = null;
  const repo = config.repository;
  const ctx = {
    config,
    space,
    now,
    repo,
    home: config.home,
    uid: process.getuid(),
    mounts,
    volumes,
    primaryMount: primary?.mount,
    quarantine,
    healthy,
    level,
    rank,
    limits: thresholds(rank),
    dataRoot,
    sizes,
    memory: await readMemory({ proc }).catch(() => null),
    processes: await scanProcesses({ proc, now }),
    unix: await unixSockets(proc),
    leases: await readLeases(space, now),
    prefixes: await temporaryPrefixes(repo, path.join(space, "tmp-prefixes.json")),
    measure: (file, options) =>
      healthy(file) ? sizes.measure(file, options) : Promise.resolve({ pending: true, hung: true }),
    async references(name, window) {
      transcripts ??= await transcriptIndex(config.home, now, window);
      return name.length >= 6 && transcripts.includes(name);
    },
    async cached(key, stamp, compute) {
      const prior = sizes.recall(key, stamp);
      if (prior !== undefined) return prior;
      const value = await compute();
      sizes.memo(key, stamp, value);
      return value;
    },
    sourceMentions: async (name) =>
      (
        await run("git", ["-C", repo, "grep", "-q", "-F", name, "--", "srcs", "make"], {
          timeout: 10e3,
        })
      ).code === 0,
  };
  return ctx;
}

const SCANNERS = [
  ["进程", scanProcessCandidates],
  ["编译命名空间", scanCompilerNamespaces],
  ["输入快照", scanCommandInputs],
  ["站点缓存", scanSiteCache],
  ["文档同步", scanDocSync],
  ["测试暂存", scanTestScratch],
  ["实验目录", scanRepositoryWorkspaces],
  ["发布", scanReleases],
  ["诊断日志", scanDiagnostics],
  ["临时目录", scanTemporary],
  ["docs 副本", scanHomeCopies],
  ["工具链", scanToolchains],
  ["数据盘", scanDataScopes],
  ["构建产物", scanDist],
];

export async function inventory(ctx, { only } = {}) {
  const candidates = [],
    errors = [],
    started = Date.now();
  for (const [label, scan] of SCANNERS) {
    if (only && !only.includes(scan)) continue;
    try {
      candidates.push(...(await scan(ctx)));
    } catch (error) {
      errors.push(`${label}：${error.message}`);
    }
  }
  await ctx.sizes.save().catch((error) => errors.push(`尺寸缓存：${error.message}`));
  return {
    at: ctx.now,
    elapsed: Date.now() - started,
    level: ctx.level,
    volumes: ctx.volumes,
    primaryMount: ctx.primaryMount,
    dataRoot: ctx.dataRoot,
    memory: ctx.memory,
    candidates,
    errors,
    pending: candidates.filter((c) => c.bytes == null && c.kind !== "process").length,
  };
}

/** Summary persisted for hints and quick status; process members are dropped. */
export async function saveInventory(space, result) {
  const slim = {
    ...result,
    host: os.hostname(),
    candidates: result.candidates.map(({ members, copy, files, ...c }) => ({ ...c, files: files?.length })),
  };
  await writeJson(path.join(space, "inventory.json"), slim);
  return slim;
}
