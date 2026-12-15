/**
 * Carry out due decisions. Every action re-checks the facts it depends on
 * immediately before acting (owner still dead, nothing holding the path,
 * nothing written since the scan) and is recorded in actions.jsonl. One
 * applying pass runs at a time per host.
 */
import path from "node:path";
import { lstat, readFile, readdir, readlink, rm, rmdir, unlink } from "node:fs/promises";
import { acquireBuildLock, processIsAlive, commandOutputLockName } from "../../platform/build-lock.mjs";
import { livePathReferences } from "../storage/cache/disk-retention.mjs";
import { readLeases } from "./space-leases.mjs";
import { holdersOf, scanProcesses, stopTree } from "./space-processes.mjs";
import { consolidate, migrate, recoverMigrations, rotateFiles } from "./space-migrate.mjs";
import { MINUTE, absent, appendJsonl, beneathPath, removeTree, run } from "./space-util.mjs";

const ORDER = [
  "unlink",
  "release-lock",
  "remove",
  "retire-namespace",
  "stop",
  "rotate",
  "clear-go",
  "retire-worktree",
  "consolidate",
  "migrate",
];

export const ledgerFile = (space) => path.join(space, "actions.jsonl");

async function stillUnheld(c) {
  const held = holdersOf(await scanProcesses(), c.path);
  if (held.length)
    throw Object.assign(Error(`正在被进程 ${held.map((p) => p.pid).join("，")} 使用`), { skip: true });
}

async function unchangedSince(c, limit) {
  const info = await lstat(c.path).catch(absent());
  if (!info) throw Object.assign(Error("已不存在"), { skip: true });
  if (c.newest != null && info.mtimeMs > c.newest + 1000 && Date.now() - info.mtimeMs < limit)
    throw Object.assign(Error("扫描后有新写入"), { skip: true });
}

async function unlinkAlias(ctx, c) {
  const info = await lstat(c.path).catch(absent());
  if (!info) return { bytes: 0 };
  if (c.class === "runtime-alias") {
    const pid = /runtime-(\d+)$/u.exec(c.path)?.[1];
    if (
      !info.isSymbolicLink() ||
      (pid && processIsAlive(Number(pid))) ||
      (await lstat(c.path + ".lock").catch(absent()))
    )
      throw Object.assign(Error("构建仍在运行"), { skip: true });
    if (info.mtimeMs > c.newest + 1000) throw Object.assign(Error("别名扫描后被更新"), { skip: true });
    await stillUnheld(c);
    if ((await readlink(c.path)) !== c.target) throw Object.assign(Error("别名已被改指"), { skip: true });
  } else if (!info.isFile()) throw Object.assign(Error("不是普通文件"), { skip: true });
  else if (c.class === "output-pin") {
    if (info.mtimeMs > c.newest + 1000) throw Object.assign(Error("扫描后被重新钉住"), { skip: true });
    const lock = path.join(ctx.repo, ".cache/site", commandOutputLockName(c.output));
    if (await lstat(lock).catch(absent())) throw Object.assign(Error("构建仍在运行"), { skip: true });
    await stillUnheld({ path: c.output });
  }
  await unlink(c.path);
  return { bytes: info.size };
}

/** A lock whose owner died is reclaimed and released through the lock protocol itself. */
async function releaseLock(ctx, c) {
  const owner = await readFile(c.path, "utf8")
    .then(JSON.parse)
    .catch(() => null);
  if (owner && Number.isInteger(owner.pid) && processIsAlive(owner.pid))
    throw Object.assign(Error(`持有者 ${owner.pid} 仍在运行`), { skip: true });
  const release = await acquireBuildLock(c.path);
  await release();
  return { bytes: 0 };
}

/**
 * Mirrors resource-manager retireOutputCache: admission and namespace locks
 * in sorted order, recheck the output, no live reader, keep build.lock until
 * the contents are gone.
 */
async function retireNamespace(ctx, c) {
  const site = path.join(ctx.repo, ".cache/site");
  const admission = path.join(site, commandOutputLockName(c.output));
  const locks = [];
  try {
    for (const file of [admission, path.join(c.path, "build.lock")].sort())
      locks.push(await acquireBuildLock(file));
    if (await lstat(c.output).catch(absent())) throw Object.assign(Error("输出已重新出现"), { skip: true });
    if ((await livePathReferences(ctx.repo, [c.path])).length)
      throw Object.assign(Error("仍有读者"), { skip: true });
    for (const name of await readdir(c.path))
      if (name !== "build.lock") await rm(path.join(c.path, name), { recursive: true, force: true });
  } catch (error) {
    if (error.code === "BUILD_LOCK_HELD") error.skip = true;
    throw error;
  } finally {
    for (const release of locks.reverse()) await release().catch(() => {});
  }
  await rmdir(c.path).catch(() => {});
  return { bytes: c.bytes ?? 0 };
}

async function removeResidue(ctx, c) {
  await unchangedSince(c, ctx.limits.residue);
  await stillUnheld(c);
  await removeTree(c.path);
  return { bytes: c.bytes ?? 0 };
}

async function stopProcesses(ctx, c) {
  const live = new Map((await scanProcesses()).map((p) => [p.pid, p]));
  const root = live.get(c.pid);
  if (!root || root.start !== c.start) return { bytes: 0, note: "进程已退出" };
  if (c.class === "preview" && c.due) {
    const lease = (await readLeases(ctx.space))
      .filter((lease) => lease.pid === c.pid && lease.start === c.start)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    if (lease?.active) throw Object.assign(Error("预览已续租"), { skip: true });
  }
  const members = c.members.filter((m) => live.get(m.pid)?.start === m.start);
  const result = await stopTree(members);
  let note = `停止 ${result.stopped} 个，强杀 ${result.killed} 个`;
  if (
    c.class === "browser" &&
    c.profile &&
    ctx.config.temporaryRoots.some((root) => beneathPath(root, c.profile) && c.profile !== root)
  ) {
    const left = holdersOf(await scanProcesses(), c.profile);
    if (!left.length) {
      await removeTree(c.profile).catch(() => {});
      note += "，已删除临时配置目录";
    }
  }
  if (c.class === "preview" && c.restart)
    note += `；重启：make preview DIR=${c.restart.directory}${c.restart.port ? " PORT=" + c.restart.port : ""}`;
  return { bytes: 0, rss: c.rss ?? root.rss, note };
}

async function migrateCandidate(ctx, c) {
  await stillUnheld(c);
  if (c.class === "experiment" || c.class === "worktree-copy")
    await unchangedSince(c, c.class === "experiment" ? ctx.limits.experimentIdle : ctx.limits.worktreeIdle);
  const extra = [];
  if (c.class === "release") extra.push("- 发布的输入钉住在原目录消失后由下一次输入回收自动解除");
  if (c.class === "worktree-copy" && c.copy) {
    extra.push(
      `- 迁移时 ${c.copy.branch}@${c.copy.head?.slice(0, 12)}；${c.copy.dirty} 处未提交改动与忽略数据随目录一并保留`,
    );
    if (c.copy.linked)
      extra.push(
        `- 这是 ${path.dirname(c.copy.common)} 的链接工作树；分支仍在主仓库，git worktree prune 会清掉失效登记`,
      );
  }
  const entry = await migrate({
    source: c.path,
    dataRoot: ctx.dataRoot,
    category: c.category ?? "experiments",
    // Release directories and plain files keep a sibling note; a directory note would change their shape.
    name: c.dataName ?? c.name,
    reason: c.reason,
    space: ctx.space,
    sibling: c.class === "release" || c.kind === "file",
    extra,
  });
  if (c.class === "worktree-copy" && c.copy?.linked)
    await run("git", ["-C", path.dirname(c.copy.common), "worktree", "prune"], { timeout: 30e3 });
  return { bytes: entry.bytes, location: entry.location, archive: entry.id };
}

async function retireWorktree(ctx, c) {
  await stillUnheld(c);
  await unchangedSince(c, ctx.limits.worktreeIdle);
  const { inspectCopy } = await import("./space-classes.mjs");
  const now = await inspectCopy(ctx, c.path);
  if (
    now.error ||
    now.dirty ||
    now.extra.length ||
    !now.merged ||
    now.dependents.length ||
    now.head !== c.copy.head
  )
    throw Object.assign(Error("状态已变化，不再满足退役条件"), { skip: true });
  if (now.linked) {
    const removed = await run(
      "git",
      ["-C", path.dirname(now.common), "worktree", "remove", "--force", c.path],
      { timeout: 600e3 },
    );
    if (removed.code !== 0) throw Error(removed.stderr.trim());
  } else await removeTree(c.path);
  return { bytes: c.bytes ?? 0, note: `${now.branch}@${now.head.slice(0, 12)} 已在主仓库` };
}

/**
 * The Go build cache is safe to delete whenever no build is using it. The
 * host's /usr/bin/go predates `go clean -cache`, so the tree is removed
 * directly after checking that nothing holds it.
 */
async function clearGo(ctx, c) {
  await stillUnheld(c);
  await removeTree(c.path);
  return { bytes: c.bytes ?? 0 };
}

const HANDLERS = {
  unlink: unlinkAlias,
  "release-lock": releaseLock,
  "retire-namespace": retireNamespace,
  remove: removeResidue,
  stop: stopProcesses,
  migrate: migrateCandidate,
  "retire-worktree": retireWorktree,
  "clear-go": clearGo,
  consolidate: async (ctx, c) => {
    await stillUnheld(c);
    const entry = await consolidate({
      source: c.path,
      dataRoot: ctx.dataRoot,
      category: c.category,
      reason: c.reason,
      space: ctx.space,
      bytes: c.bytes,
    });
    // Consolidation frees nothing on the primary disk; it only tidies the data disk.
    return { bytes: 0, moved: c.bytes, location: entry.location, archive: entry.id };
  },
  rotate: async (ctx, c) => {
    const entry = await rotateFiles({
      base: c.path,
      files: c.files,
      dataRoot: ctx.dataRoot,
      olderThan: Date.now() - 10 * MINUTE,
      reason: c.reason,
    });
    return { bytes: entry?.bytes ?? 0, location: entry?.location, archive: entry?.id };
  },
};

/**
 * Apply every due candidate (or those in `select`). Returns per-candidate
 * results; a held lock means another pass is running and nothing is done.
 */
export async function applyCandidates(
  ctx,
  candidates,
  { select, onResult = () => {}, deadline = Infinity } = {},
) {
  let release;
  try {
    release = await acquireBuildLock(path.join(ctx.space, "apply.lock"));
  } catch (error) {
    if (error.code === "BUILD_LOCK_HELD") return { state: "busy", owner: error.owner, results: [] };
    throw error;
  }
  const results = [];
  try {
    const recovered = await recoverMigrations(ctx.space);
    for (const item of recovered)
      await appendJsonl(ledgerFile(ctx.space), { at: Date.now(), action: "recover", ...item });
    // A person selecting ids overrides retention evidence but not the safety rechecks inside each handler.
    const due = candidates
      .filter((c) => (select ? select.has(c.id) : c.due))
      .map((c) => (select && !c.due ? { ...c, action: c.intent } : c))
      .filter((c) => HANDLERS[c.action])
      .sort((a, b) => ORDER.indexOf(a.action) - ORDER.indexOf(b.action) || (b.bytes ?? 0) - (a.bytes ?? 0));
    for (const c of due) {
      if (Date.now() > deadline) {
        results.push({ c, status: "deferred", error: "本轮时间用尽" });
        continue;
      }
      if (["migrate", "consolidate", "rotate"].includes(c.action) && !ctx.dataRoot) {
        results.push({ c, status: "skipped", error: "数据盘不可用" });
        continue;
      }
      const started = Date.now();
      let record;
      try {
        const outcome = await HANDLERS[c.action](ctx, c);
        record = { c, status: "done", ...outcome };
      } catch (error) {
        record = { c, status: error.skip ? "skipped" : "failed", error: error.message };
      }
      record.elapsed = Date.now() - started;
      results.push(record);
      const { c: item, ...rest } = record;
      await appendJsonl(ledgerFile(ctx.space), {
        at: Date.now(),
        id: item.id,
        class: item.class,
        action: item.action,
        path: item.path,
        name: item.name,
        reason: item.reason,
        ...rest,
      });
      onResult(record);
    }
  } finally {
    await release();
  }
  return { state: "done", results };
}

export async function readLedger(space, { since = 0, limit = 200 } = {}) {
  const lines = [];
  for (const file of [ledgerFile(space) + ".previous", ledgerFile(space)]) {
    const text = await readFile(file, "utf8").catch(() => "");
    for (const line of text.split("\n")) {
      if (!line) continue;
      try {
        const value = JSON.parse(line);
        if (value.at >= since) lines.push(value);
      } catch {
        /* torn tail line */
      }
    }
  }
  return lines.slice(-limit);
}
