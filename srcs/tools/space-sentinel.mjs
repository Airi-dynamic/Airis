#!/usr/bin/env node
/**
 * Background governance for the dev box. Started by docs commands (make
 * host-env, build maintenance) and by cron; one instance per host. While docs
 * work is active it watches processes every minute and runs a full pass every
 * ten minutes, applying due decisions at idle I/O priority. Six hours after
 * the last docs command an on-demand runner exits. The installed runner stays
 * supervised and reduces idle full passes to once per hour.
 *
 *   space-sentinel.mjs run [--once]   foreground loop (or a single pass)
 *   space-sentinel.mjs ensure         start the loop if docs work is recent
 *   space-sentinel.mjs install|uninstall|status
 */
import path from "node:path";
import { readFile, stat, unlink, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { processIdentity } from "../compiler/storage/cache/storage-lifecycle.mjs";
import { makeHistoryDirectory, durableHistoryWrite } from "../compiler/storage/proofs/durable-history.mjs";
import { acquireBuildLock } from "../platform/build-lock.mjs";
import { loadSpaceConfig, levelName, levelRank, spaceDirectory } from "../compiler/space/space-config.mjs";
import { createContext, inventory, saveInventory } from "../compiler/space/space-inventory.mjs";
import { applyCandidates } from "../compiler/space/space-actions.mjs";
import { scanProcessCandidates } from "../compiler/space/space-classes.mjs";
import { ensureSpaceSentinel, sentinelRunning, sentinelOwner } from "../compiler/space/space-ensure.mjs";
import { maintenanceWorkspaces } from "../compiler/authoring/maintenance-workspaces.mjs";
import { resourcePolicy } from "../compiler/execution/resources/resource-policy.mjs";
import { requestResourceMaintenance } from "../compiler/execution/resources/resource-queue.mjs";
import { GiB, HOUR, MINUTE, absent, formatBytes, localTime, run } from "../compiler/space/space-util.mjs";

const space = spaceDirectory(),
  config = loadSpaceConfig();
const [command = "status", ...flags] = process.argv.slice(2);
const IDLE_EXIT = 6 * HOUR,
  FULL_EVERY = 10 * MINUTE,
  PROCESS_EVERY = MINUTE,
  CRON_EVERY = HOUR;
const MARK = "# airi-docs-space";
const scriptPath = fileURLToPath(import.meta.url);
const persistent = process.env.AIRI_DOCS_SPACE_PERSISTENT === "1";
const log = (message) => console.log(`${new Date().toISOString()} ${message}`);

async function lastActivity() {
  return (await stat(path.join(space, "activity")).catch(absent()))?.mtimeMs ?? 0;
}

/** One-line hint shown by docs commands; rewritten at most hourly while it holds. */
async function writeHint(result, applied) {
  const file = path.join(space, "hint.txt");
  const due = result.candidates.filter((c) => c.due),
    dueBytes = due.reduce((s, c) => s + (c.bytes ?? 0), 0);
  const failed = applied.filter((r) => r.status === "failed");
  const exposedCount = result.candidates.filter((c) => c.class === "exposed").length;
  const primary = result.volumes.find((v) => v.mount === result.primaryMount);
  const parts = [];
  if (levelRank[result.level] >= 1)
    parts.push(`主盘${levelName[result.level]}，可用 ${formatBytes(primary?.available)}`);
  if (dueBytes >= 10 * GiB) parts.push(`待整理 ${formatBytes(dueBytes)}`);
  if (failed.length) parts.push(`${failed.length} 项整理失败`);
  if (exposedCount) parts.push(`${exposedCount} 个 docs 进程对局域网监听`);
  for (const v of result.volumes)
    if (v.health !== "healthy") parts.push(`${v.mount} ${v.health === "hung" ? "挂死" : "恢复观察中"}`);
  if (!parts.length) {
    await unlink(file).catch(absent());
    return;
  }
  const previous = await stat(file).catch(absent());
  const text = `[docs 空间] ${parts.join("；")}。后台整理在运行，详情 make space\n`;
  if (previous && Date.now() - previous.mtimeMs < HOUR && (await readFile(file, "utf8")) === text) return;
  await writeFile(file, text);
}

async function fullPass(deadline) {
  const ctx = await createContext({ config, space, budget: 120e3, patient: true });
  const result = await inventory(ctx);
  await saveInventory(space, result);
  let applied = [];
  if (config.automatic && result.candidates.some((c) => c.due)) {
    const automaticCandidates = result.candidates.filter(
      (c) =>
        (config.automaticMigrations ||
          !["migrate", "consolidate", "rotate", "retire-worktree"].includes(c.action)) &&
        (c.class !== "tmp-residue" || c.known),
    );
    const outcome = await applyCandidates(ctx, automaticCandidates, { deadline });
    applied = outcome.results;
  }
  // Cache work is independent of migration candidates and disk watermarks.
  // Wake the existing durable worker, without refreshing our own activity.
  if (config.automatic) {
    const roots = new Set(
      resourcePolicy(path.dirname(space)).periodicWorkspaces ?? [
        config.repository,
        ...(await maintenanceWorkspaces(path.dirname(space), {
          onError: (file, error) => result.errors.push(`工作区登记 ${file}：${error.message}`),
        })),
        ...result.candidates.filter((c) => c.class === "worktree-copy").map((c) => c.path),
      ],
    );
    for (const root of roots) {
      try {
        await requestResourceMaintenance(root, {
          directory: path.dirname(space),
          currentOutputs: true,
          cacheOnly: true,
          wakeSpace: false,
        });
      } catch (error) {
        result.errors.push(`缓存维护 ${root}：${error.message}`);
      }
    }
  }
  await writeHint(result, applied);
  await writeFile(
    path.join(space, "last-pass.json"),
    JSON.stringify({
      at: Date.now(),
      level: result.level,
      elapsed: result.elapsed,
      pending: result.pending,
      applied: applied.length,
      done: applied.filter((r) => r.status === "done").length,
    }) + "\n",
  );
  const done = applied.filter((r) => r.status === "done");
  log(
    `full level=${result.level} candidates=${result.candidates.length} due=${result.candidates.filter((c) => c.due).length}` +
      ` applied=${done.length} freed=${formatBytes(done.reduce((s, r) => s + (r.bytes ?? 0), 0))} pending=${result.pending}` +
      `${result.errors.length ? " errors=" + result.errors.join(" | ") : ""}`,
  );
}

async function processPass() {
  const ctx = await createContext({ config, space, budget: 2e3, samples: 1 });
  const result = await inventory(ctx, { only: [scanProcessCandidates] });
  if (config.automatic && result.candidates.some((c) => c.due)) {
    const { results } = await applyCandidates(ctx, result.candidates, { deadline: Date.now() + 2 * MINUTE });
    for (const r of results)
      log(`process ${r.status} ${r.c.class} pid=${r.c.pid} ${r.note ?? r.error ?? ""}`);
  }
}

async function loop({ once }) {
  let release;
  try {
    release = await acquireBuildLock(path.join(space, "sentinel.lock"));
  } catch (error) {
    if (error.code === "BUILD_LOCK_HELD") return;
    throw error;
  }
  await durableHistoryWrite(
    path.join(space, "sentinel-owner.json"),
    JSON.stringify({
      version: 1,
      owner: await processIdentity(),
      script: scriptPath,
    }),
  );
  await writeFile(path.join(space, "sentinel.pid"), String(process.pid));
  let stopping = false;
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"])
    process.on(signal, () => {
      stopping = true;
    });
  log(`start pid=${process.pid}${once ? " once" : ""}`);
  let lastFull = 0,
    lastProcess = 0,
    seenActivity = await lastActivity();
  try {
    while (!stopping) {
      const now = Date.now(),
        activity = await lastActivity();
      // A docs command since the last pass brings the next full pass forward.
      const prompted = activity > seenActivity && now - lastFull > 2 * MINUTE;
      const fullEvery = persistent && now - activity > IDLE_EXIT ? HOUR : FULL_EVERY;
      if (once || now - lastFull >= fullEvery || prompted) {
        seenActivity = activity;
        await fullPass(now + 30 * MINUTE).catch((error) => log(`full failed: ${error.stack ?? error}`));
        lastFull = Date.now();
        if (once) break;
      } else if (now - lastProcess >= PROCESS_EVERY) {
        await processPass().catch((error) => log(`process failed: ${error.message}`));
        lastProcess = Date.now();
      }
      if (!persistent && Date.now() - Math.max(activity, lastStart) > IDLE_EXIT) {
        log("idle exit");
        break;
      }
      for (let i = 0; i < 15 && !stopping; i++) await delay(1000);
    }
  } finally {
    await unlink(path.join(space, "sentinel.pid")).catch(absent());
    await unlink(path.join(space, "sentinel-owner.json")).catch(absent());
    await release();
    log("stop");
  }
}
const lastStart = Date.now();

/**
 * Cron entry: keep the loop alive while docs work is recent; otherwise run a
 * single pass at most hourly so slow growth is still handled.
 */
async function ensure() {
  if (sentinelRunning(space)) {
    const installed = await readFile(path.join(space, "executor.json"), "utf8")
      .then(JSON.parse)
      .catch(absent());
    const running = sentinelOwner(space);
    if (installed?.script === scriptPath && running && running.script !== scriptPath) {
      // A checkout using an older ensure helper can wake its old runner first.
      // Ask that owned sentinel to finish its current transaction and exit;
      // the next supervisor pass starts the explicitly installed executor.
      process.kill(running.pid, "SIGTERM");
      log(`requested old sentinel ${running.pid} to finish before executor upgrade`);
    }
    return;
  }
  if (persistent || Date.now() - (await lastActivity()) < IDLE_EXIT) {
    ensureSpaceSentinel({ space });
    return;
  }
  const last = await readFile(path.join(space, "last-pass.json"), "utf8")
    .then(JSON.parse)
    .catch(() => null);
  if (!last || Date.now() - last.at > CRON_EVERY) await loop({ once: true });
}

async function crontab(lines) {
  const current = await run("crontab", ["-l"], { timeout: 10e3 });
  const kept = (current.code === 0 ? current.stdout : "").split("\n").filter((l) => l && !l.includes(MARK));
  const next = [...kept, ...lines].join("\n") + "\n";
  const written = await run("crontab", ["-"], { timeout: 10e3, input: next });
  if (written.code !== 0) throw Error(`crontab 写入失败：${written.stderr.trim()}`);
}

async function install() {
  await makeHistoryDirectory(space);
  const script = scriptPath;
  await durableHistoryWrite(path.join(space, "executor.json"), JSON.stringify({ version: 1, script }));
  const quote = (value) => "'" + String(value).replaceAll("'", "'\\''") + "'";
  const environment = process.env.AIRI_DOCS_RESOURCE_STATE
    ? `AIRI_DOCS_RESOURCE_STATE=${quote(process.env.AIRI_DOCS_RESOURCE_STATE)} `
    : "";
  // Cron treats percent specially even inside shell quotes.
  const entry =
    `${environment}AIRI_DOCS_SPACE_PERSISTENT=1 nice -n 15 ionice -c3 ${quote(process.execPath)} ${quote(script)} ensure >>${quote(path.join(space, "sentinel.log"))} 2>&1`.replaceAll(
      "%",
      "\\%",
    );
  await crontab([`*/10 * * * * ${entry} ${MARK}`, `@reboot ${entry} ${MARK}`]);
  console.log("已安装 cron：每 10 分钟确认一次后台整理（make space ACTION=sentinel ARGS=uninstall 移除）");
}

async function status() {
  const last = await readFile(path.join(space, "last-pass.json"), "utf8")
    .then(JSON.parse)
    .catch(() => null);
  const cron = await run("crontab", ["-l"], { timeout: 10e3 });
  const pid = await readFile(path.join(space, "sentinel.pid"), "utf8").catch(() => null);
  console.log(
    `后台整理：${sentinelRunning(space) ? `运行中（pid ${pid}）` : "未运行"}；cron ${cron.stdout.includes(MARK) ? "已安装" : "未安装"}`,
  );
  if (last)
    console.log(
      `上次全量：${localTime(last.at)}，主盘${levelName[last.level]}，处理 ${last.done}/${last.applied} 项，用时 ${(last.elapsed / 1000).toFixed(1)} s`,
    );
  console.log(`日志：${path.join(space, "sentinel.log")}；记录：${path.join(space, "actions.jsonl")}`);
}

const commands = {
  run: () => loop({ once: flags.includes("--once") }),
  ensure,
  install,
  status,
  uninstall: async () => {
    await crontab([]);
    const installed = await readFile(path.join(space, "executor.json"), "utf8")
      .then(JSON.parse)
      .catch(absent());
    if (installed?.script === scriptPath) {
      const running = sentinelOwner(space);
      if (running?.script === scriptPath) process.kill(running.pid, "SIGTERM");
      await unlink(path.join(space, "executor.json")).catch(absent());
    }
    console.log("已移除 cron；本执行器的守护会在当前维护结束后退出");
  },
};
if (!commands[command]) {
  console.error(`未知子命令 ${command}`);
  process.exit(2);
}
await commands[command]();
