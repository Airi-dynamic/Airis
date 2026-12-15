#!/usr/bin/env node
/**
 * `make space` and friends: what occupies the dev box for docs work, what the
 * governance will do about it, and the few manual operations on archives,
 * experiments and previews. Observation is the default; APPLY=1 acts.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { lstat, mkdir, open, readFile, realpath } from "node:fs/promises";
import { loadSpaceConfig, levelName, spaceDirectory } from "../compiler/space/space-config.mjs";
import { createContext, inventory, saveInventory } from "../compiler/space/space-inventory.mjs";
import { applyCandidates, readLedger } from "../compiler/space/space-actions.mjs";
import { ACTION_LABEL, CLASS_LABEL } from "../compiler/space/space-classes.mjs";
import { readLeases, writeLease } from "../compiler/space/space-leases.mjs";
import { deleteArchive, readIndex, restore } from "../compiler/space/space-migrate.mjs";
import { selectHistory } from "../compiler/execution/resources/resource-history.mjs";
import { previewEntryUrl, requestPreview } from "./playground-preview.mjs";
import {
  DAY,
  NOTE,
  absent,
  beneathPath,
  formatAge,
  formatBytes,
  localTime,
  parseDuration,
} from "../compiler/space/space-util.mjs";

// Options are `--flag` or `--name=value`; everything else is positional.
const [command = "status", ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter((a) => a.startsWith("--") && !a.includes("=")));
const value = (name) => rest.find((a) => a.startsWith(name + "="))?.slice(name.length + 1) || undefined;
const positional = rest.filter((a) => !a.startsWith("--"));
const space = spaceDirectory();
function archiveRoots() {
  const { dataRoots, dataScopes } = loadSpaceConfig(space);
  return [...new Set([...dataRoots, ...dataScopes.map((scope) => path.join(scope, "docs-space"))])];
}
const bold = (text) => (process.stdout.isTTY && !process.env.NO_COLOR ? `\x1b[1m${text}\x1b[0m` : text);
const fail = (message) => {
  console.error("错误：" + message);
  process.exit(2);
};

function volumeLine(v) {
  if (v.health !== "healthy")
    return `  ${v.mount.padEnd(16)} ${v.health === "hung" ? "挂死" : "恢复观察中"}：${v.reason ?? ""}；不读不写`;
  return `  ${v.mount.padEnd(16)} 可用 ${formatBytes(v.available).padStart(6)} / ${formatBytes(v.total)}`;
}

const groupKey = (c) => `${c.class}\0${c.action}\0${c.due ? 1 : 0}`;

function summarize(result, config, { detail }) {
  const lines = [];
  const primary = result.volumes.find((v) => v.mount === result.primaryMount);
  lines.push(
    bold(`docs 空间：主盘${levelName[result.level]}（可用 ${formatBytes(primary?.available)}）`) +
      `  数据盘 ${result.dataRoot ?? "不可用"}  ${localTime(result.at)}`,
  );
  for (const v of result.volumes) lines.push(volumeLine(v));
  if (result.memory)
    lines.push(
      `  内存可用 ${formatBytes(result.memory.available)} / ${formatBytes(result.memory.total)}，脏页 ${formatBytes(result.memory.dirty)}，共享内存 ${formatBytes(result.memory.shmem)}`,
    );
  const groups = new Map();
  for (const c of result.candidates) {
    const group = groups.get(groupKey(c)) ?? {
      class: c.class,
      action: c.action,
      due: c.due,
      items: [],
      bytes: 0,
    };
    group.items.push(c);
    group.bytes += c.bytes ?? 0;
    groups.set(groupKey(c), group);
  }
  const due = [...groups.values()].filter((g) => g.due).sort((a, b) => b.bytes - a.bytes);
  const watch = [...groups.values()].filter((g) => !g.due && g.action === "report");
  const kept = [...groups.values()]
    .filter((g) => !g.due && g.action !== "report")
    .sort((a, b) => b.bytes - a.bytes);
  const show = (group, limit) => {
    lines.push(
      `  ${ACTION_LABEL[group.action] ?? group.action} ${CLASS_LABEL[group.class] ?? group.class} ×${group.items.length}` +
        (group.bytes ? `  ${formatBytes(group.bytes)}` : ""),
    );
    for (const c of group.items.sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0)).slice(0, limit))
      lines.push(
        `    [${c.id}] ${String(c.bytes == null ? "" : formatBytes(c.bytes)).padStart(6)}  ${display(c, config.home)}  — ${c.reason}`,
      );
    if (group.items.length > limit)
      lines.push(`    … 另有 ${group.items.length - limit} 项（DETAIL=1 全部列出）`);
  };
  if (due.length) {
    const total = due.reduce((s, g) => s + g.bytes, 0);
    lines.push("", bold(`待处理（可回收约 ${formatBytes(total)}）`));
    for (const group of due) show(group, detail ? Infinity : 4);
  }
  if (watch.length) {
    lines.push("", bold("需要关注"));
    for (const group of watch) show(group, detail ? Infinity : 6);
  }
  if (kept.length) {
    lines.push(
      "",
      bold("保留") +
        (detail
          ? ""
          : `（${kept.reduce((s, g) => s + g.items.length, 0)} 项，${formatBytes(kept.reduce((s, g) => s + g.bytes, 0))}）`),
    );
    if (detail) for (const group of kept) show(group, Infinity);
    else for (const group of kept.filter((g) => g.bytes > 256 * 2 ** 20).slice(0, 4)) show(group, 3);
  }
  if (result.pending)
    lines.push("", `${result.pending} 项大小仍在测量（后台守护会补齐；立即测量用 make space FRESH=1）`);
  for (const error of result.errors) lines.push(`扫描告警：${error}`);
  lines.push(
    "",
    due.length
      ? "执行：make space APPLY=1（只处理上面“待处理”；也可 IDS=id1,id2 只处理指定项）"
      : "当前没有待处理项。",
    "其他：make space ACTION=archive 查看数据盘归档 · make space ACTION=find Q=… 查找迁走的路径 · make space ACTION=experiment NAME=… 登记实验目录 · make preview DIR=…",
  );
  return lines.join("\n");
}

const display = (c, home) => {
  if (c.kind === "process") return `${c.class === "preview" ? "预览 " : ""}pid ${c.pid} ${c.name}`;
  return c.path.startsWith(home + "/") ? "~/" + c.path.slice(home.length + 1) : c.path;
};

async function status() {
  const config = loadSpaceConfig(space);
  const fresh = flags.has("--fresh");
  const ctx = await createContext({
    config,
    space,
    budget: fresh ? 900e3 : Number(value("--budget") ?? 8e3),
  });
  let result = await inventory(ctx);
  await saveInventory(space, result);
  if (flags.has("--json") && !flags.has("--apply")) {
    console.log(JSON.stringify(result, (k, v) => (k === "members" ? undefined : v), 1));
    return;
  }
  if (!flags.has("--apply")) {
    console.log(summarize(result, config, { detail: flags.has("--detail") }));
    return;
  }
  const ids = value("--ids")?.split(",").filter(Boolean);
  const select = ids ? new Set(ids) : null;
  if (select)
    for (const id of select)
      if (!result.candidates.some((c) => c.id === id)) fail(`没有 id 为 ${id} 的候选；先运行 make space`);
  const { state, owner, results } = await applyCandidates(ctx, result.candidates, {
    select,
    onResult: (r) =>
      console.log(
        `${r.status === "done" ? "✓" : r.status === "skipped" ? "·" : "✗"} ${ACTION_LABEL[r.c.action]} ${display(r.c, config.home)}` +
          `${r.bytes ? "  " + formatBytes(r.bytes) : ""}${r.location ? " → " + r.location : ""}${r.note ? "  " + r.note : ""}${r.error ? "  " + r.error : ""}`,
      ),
  });
  if (state === "busy") {
    console.log(`另一个整理进程（pid ${owner?.pid}）正在执行；稍后再看 make space`);
    return;
  }
  const done = results.filter((r) => r.status === "done");
  console.log(
    `\n完成 ${done.length} 项，释放约 ${formatBytes(done.reduce((s, r) => s + (r.bytes ?? 0), 0))}；` +
      `跳过 ${results.filter((r) => r.status === "skipped").length}，失败 ${results.filter((r) => r.status === "failed").length}。记录：${path.join(space, "actions.jsonl")}`,
  );
  if (results.some((r) => r.status === "failed")) process.exitCode = 1;
}

async function archives() {
  const entries = await readIndex(archiveRoots());
  const live = entries.filter((e) => !e.deletedAt && !e.restoredAt);
  const sub = positional[0] ?? "list";
  if (sub === "list") {
    if (!live.length) {
      console.log("数据盘上没有 docs 归档。");
      return;
    }
    console.log(
      bold(`数据盘归档 ${live.length} 项，共 ${formatBytes(live.reduce((s, e) => s + (e.bytes ?? 0), 0))}`) +
        "（默认永久保留）",
    );
    live.forEach((e, i) =>
      console.log(
        `${String(i + 1).padStart(3)}. [${e.id}] ${formatBytes(e.bytes).padStart(6)}  ${(e.createdAt ?? "").slice(0, 10)}  ${e.location}\n` +
          `       原 ${e.origin}${e.reason ? "  — " + e.reason : ""}`,
      ),
    );
    console.log(
      "\n删除：make space ACTION=archive ARGS='delete \"3-5\"'（编号、ids 1,4、before 2026-10-01、all），确认后加 --apply；搬回：make space ACTION=restore NAME=<id>",
    );
    return;
  }
  if (sub !== "delete") fail("用法：space archive [list|delete <选择>] [--apply]");
  const expression = positional[1];
  if (!expression) fail('缺少选择表达式，例如 "3-5" 或 "before 2026-10-01"');
  const ids = new Set(selectHistory(live, expression));
  const chosen = live.filter((e) => ids.has(e.id));
  for (const e of chosen)
    console.log(
      `${flags.has("--apply") ? "删除" : "将删除"} [${e.id}] ${formatBytes(e.bytes)} ${e.location}`,
    );
  if (!flags.has("--apply")) {
    console.log(`\n共 ${chosen.length} 项；确认后加 --apply 永久删除`);
    return;
  }
  for (const e of chosen) await deleteArchive(e);
  console.log(
    `已删除 ${chosen.length} 项，释放约 ${formatBytes(chosen.reduce((s, e) => s + (e.bytes ?? 0), 0))}`,
  );
}

async function findArchive(query) {
  if (!query) fail("用法：make space ACTION=find Q=<原路径或名字>");
  const absolute = path.resolve(query);
  const entries = await readIndex(archiveRoots());
  const hits = entries.filter(
    (e) =>
      e.id === query ||
      e.name === query ||
      beneathPath(e.origin, absolute) ||
      beneathPath(absolute, e.origin) ||
      e.origin?.includes(query),
  );
  if (!hits.length) {
    for (let dir = absolute; dir !== path.dirname(dir); dir = path.dirname(dir)) {
      const note =
        (await readFile(path.join(dir, NOTE), "utf8").catch(() => null)) ??
        (await readFile(dir + "." + NOTE, "utf8").catch(() => null));
      if (note) {
        console.log(`${dir} 留有迁移说明：\n\n${note}`);
        return;
      }
    }
    console.log(`没有找到 ${query} 的迁移记录。`);
    return;
  }
  for (const e of hits) {
    const inside = beneathPath(e.origin, absolute)
      ? path.join(e.location, path.relative(e.origin, absolute))
      : e.location;
    console.log(
      `[${e.id}] ${e.origin}\n  → ${inside}${e.deletedAt ? "（已永久删除）" : e.restoredAt ? `（已搬回 ${e.restoredTo}）` : ""}\n  ${(e.createdAt ?? "").slice(0, 16)} ${e.reason ?? ""}`,
    );
  }
}

async function restoreArchive(name) {
  if (!name) fail("用法：make space ACTION=restore NAME=<id 或名字> [TO=<目标目录>]");
  const entries = (await readIndex(archiveRoots())).filter((e) => !e.deletedAt && !e.restoredAt);
  const matches = entries.filter((e) => e.id === name || e.name === name);
  if (matches.length !== 1)
    fail(
      matches.length
        ? `名字 ${name} 对应多个归档，请用 id：${matches.map((e) => e.id).join("，")}`
        : `没有归档 ${name}；make space ACTION=archive 查看`,
    );
  const result = await restore(matches[0], { to: value("--to"), space });
  console.log(`已搬回 ${result.origin}${result.kept ? "（归档包仍保留在数据盘）" : ""}`);
}

/** Register a manual experiment directory under `.cache` with an optional lease. */
async function experiment(name) {
  if (!name || name === "." || name === ".." || /[\\/\0\r\n]/u.test(name))
    fail("用法：make space ACTION=experiment NAME=<实验名> [TTL=7d]；名字必须是单个目录名");
  const ttl = value("--ttl");
  const directory = path.join(loadSpaceConfig(space).repository, ".cache", name);
  await mkdir(directory, { recursive: true });
  const lease = await writeLease(space, {
    kind: "experiment",
    path: directory,
    name,
    expiresAt: ttl === "never" ? null : Date.now() + parseDuration(ttl ?? "3d"),
  });
  console.log(directory);
  console.error(
    `实验目录已登记${lease.expiresAt ? `，${localTime(lease.expiresAt)} 前保留在原处` : "，长期保留"}；之后闲置会迁到数据盘并留下说明。make space 查看占用。`,
  );
}

/** Detached local previews own their idle timeout and respond to explicit control. */
async function preview(directory) {
  if (!directory) fail("用法：make preview [DIR=<目录>] [ACTION=start|stop|status]");
  const action = value("--action") ?? "start";
  const documentEntry = value("--document")?.replace(/\.md$/u, ".html");
  if (!["start", "stop", "status", "touch"].includes(action)) fail("ACTION 使用 start、stop 或 status");
  const served = await realpath(directory).catch(absent(path.resolve(directory))),
    leases = (await readLeases(space)).filter((lease) => lease.kind === "preview" && lease.path === served),
    selected = leases.filter(
      (lease) =>
        (!value("--port") || lease.port === Number(value("--port"))) &&
        (!value("--host") || lease.host === value("--host")),
    );
  if (action !== "start") {
    let running = 0;
    // A successful build touches every managed preview of this output, even
    // when the user chose a different port for its original launch.
    for (const lease of action === "touch" ? leases : selected) {
      const state = await requestPreview(lease, action);
      if (!state) continue;
      running++;
      if (action === "status")
        console.log(
          `${documentEntry ? previewEntryUrl(lease.url, documentEntry) : lease.url}  运行中（pid ${state.pid}）\n  目录 ${state.root}\n  最近活动 ${localTime(state.lastActivity)}；闲置截止 ${localTime(state.idleDeadline)}`,
        );
      if (action === "stop") console.log(`${lease.url}  已停止；产物保留在 ${state.root}`);
    }
    if (!running && action !== "touch") console.log(`${served}  没有运行中的受管预览`);
    return;
  }
  if (!(await lstat(served).catch(absent()))?.isDirectory()) fail(`${served} 不是目录；请先成功构建`);
  const host = value("--host") ?? "127.0.0.1";
  const ttl = parseDuration(value("--ttl") ?? "24h");
  if (!(ttl > 0) || !Number.isFinite(ttl)) fail("TTL 必须是正的闲置时长");
  let port = Number(value("--port") ?? 8000),
    state,
    address,
    log;
  // The common local preview already owns this directory. A custom network
  // profile still goes through the server's existing profile identity check.
  if (!process.env.NETWORK_PROFILE)
    for (const lease of selected.filter((lease) => lease.host === host && lease.networkProfile === null)) {
      state = await requestPreview(lease, "touch", { idleMs: ttl });
      if (state) {
        port = lease.port;
        address = documentEntry ? previewEntryUrl(lease.url, documentEntry) : lease.url;
        log = lease.log ?? path.join(space, "previews", `${port}.log`);
        break;
      }
    }
  if (!state && !value("--port"))
    for (const lease of selected.filter((lease) => lease.host === host)) {
      if (await requestPreview(lease)) {
        port = lease.port;
        break;
      }
    }
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail("PORT 必须是 1–65535");
  if (!state) {
    log = path.join(space, "previews", `${port}.log`);
    await mkdir(path.dirname(log), { recursive: true });
    const output = await open(log, "a");
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("./playground-preview.mjs", import.meta.url)),
        "--root",
        served,
        "--entry",
        documentEntry ?? "index.html",
        "--port",
        String(port),
        "--host",
        host,
        "--managed",
        "--idle-ms",
        String(ttl),
        ...(value("--port") ? [] : ["--auto-port"]),
      ],
      {
        detached: true,
        stdio: ["ignore", output.fd, output.fd, "ipc"],
        env: { ...process.env, DOCS_SPACE_LEASE: "preview", DOCS_PREVIEW_LOG: log },
      },
    );
    const ready = await new Promise((resolve, reject) => {
      child.once("message", resolve);
      child.once("error", reject);
      child.once("exit", (code) => reject(Error(`预览启动失败 (${code})，见 ${log}`)));
    }).finally(async () => {
      if (child.connected) child.disconnect();
      child.unref();
      await output.close();
    });
    port = Number(new URL(ready.url).port);
    for (const lease of await readLeases(space)) {
      if (lease.kind !== "preview" || lease.path !== served || lease.port !== port || lease.host !== host)
        continue;
      state = await requestPreview(lease, "touch", { idleMs: ttl });
      if (state) {
        if (lease.url !== ready.url) {
          const registration = { ...lease, url: ready.url, entry: documentEntry ?? "index.html" };
          delete registration.file;
          delete registration.active;
          await writeLease(space, registration);
        }
        break;
      }
    }
    if (ready.reused && !state) {
      console.log(`${ready.url}  （复用已有预览，不接管其生命周期；日志 ${log}）`);
      return;
    }
    if (!state) fail(`预览已退出，见 ${log}`);
    address = ready.url;
  }
  console.log(`${address}  （pid ${state.pid}，闲置 ${formatAge(state.idleMs)} 后自动停止；日志 ${log}）`);
  if (host !== "127.0.0.1" && host !== "localhost")
    console.log("注意：绑定非回环地址，局域网可直接访问，且没有认证。");
  if (host === "127.0.0.1") console.log(`远程查看：ssh -L ${port}:127.0.0.1:${port} <开发机>`);
}

async function history() {
  const since = Date.now() - Number(value("--days") ?? 3) * DAY;
  const lines = await readLedger(space, { since });
  if (!lines.length) {
    console.log("最近没有整理记录。");
    return;
  }
  for (const l of lines)
    console.log(
      `${localTime(l.at)} ${l.status ?? l.action} ${ACTION_LABEL[l.action] ?? l.action} ${l.path ?? l.source ?? ""}` +
        `${l.bytes ? " " + formatBytes(l.bytes) : ""}${l.location ? " → " + l.location : ""}${l.error ? " " + l.error : ""}`,
    );
}

async function leases() {
  for (const l of await readLeases(space))
    console.log(
      `${l.active ? "有效" : "过期"} ${l.kind} ${l.path}${l.pid ? " pid " + l.pid : ""}${l.expiresAt ? " 到 " + localTime(l.expiresAt) : ""}`,
    );
}

const commands = {
  status,
  archive: archives,
  find: () => findArchive(positional[0]),
  restore: () => restoreArchive(positional[0]),
  exp: () => experiment(positional[0]),
  preview: () => preview(positional[0]),
  history,
  leases,
};
if (!commands[command]) fail(`未知子命令 ${command}；可用：${Object.keys(commands).join("，")}`);
await commands[command]();
