/**
 * Moving things to the data disk and back. A move is a verified copy followed
 * by deletion of the source: the source listing must not change while it is
 * copied, the copy must list identically and be flushed, and nothing may hold
 * the source when it is deleted. Every move leaves a note where the object
 * was and an entry in the data root's index.jsonl; archives are kept until a
 * person deletes them through `make space ACTION=archive`.
 */
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileStamp } from "../../src/shared/file-stat.mjs";
import os from "node:os";
import {
  appendFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { holdersOf, scanProcesses } from "./space-processes.mjs";
import {
  NOTE,
  absent,
  compareListings,
  listTree,
  localTime,
  removeTree,
  run,
  sha,
  writeJson,
} from "./space-util.mjs";

export const MANIFEST = ".docs-space-manifest.json";
const RSYNC = ["-aHAX", "--numeric-ids", "--delete"];

const throttled = (command, args) => ["ionice", ["-c3", "nice", "-n19", command, ...args]];

export async function appendIndex(dataRoot, entry) {
  await mkdir(dataRoot, { recursive: true });
  await appendFile(path.join(dataRoot, "index.jsonl"), JSON.stringify(entry) + "\n", { mode: 0o600 });
}

/**
 * Archive entries across data roots. Older lines carry no id; their id is
 * derived from the location. Later lines with restoredAt/deletedAt close them.
 */
export async function readIndex(dataRoots) {
  const byId = new Map();
  for (const root of dataRoots) {
    const text = await readFile(path.join(root, "index.jsonl"), "utf8").catch(() => "");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!entry.location) continue;
      const id = entry.id ?? sha(entry.location).slice(0, 8);
      const prior = byId.get(id);
      if (entry.restoredAt || entry.deletedAt) {
        if (prior) Object.assign(prior, entry, { id });
        continue;
      }
      byId.set(id, { ...entry, id, root, createdAt: entry.createdAt ?? entry.relocatedAt ?? entry.movedAt });
    }
  }
  return [...byId.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

/** A free target under the data root; same-named archives get a time suffix. */
async function targetFor(dataRoot, category, name, now) {
  const base = path.join(dataRoot, category, name);
  if (!(await lstat(base).catch(absent()))) return base;
  const stamp = new Date(now).toISOString().replace(/[-:]/gu, "").slice(0, 15);
  return `${base}.${stamp}.${randomUUID()}`;
}

function noteText({ origin, location, reason, restore, extra = [] }) {
  return [
    "# 本目录已迁移到数据盘",
    "",
    `- 时间：${new Date().toISOString()}（${localTime(Date.now())}）`,
    `- 原位置：${origin}`,
    `- 新位置：${location}`,
    `- 原因：${reason}`,
    "- 方式：rsync -aHAX 复制并逐项核对列表后删除源，权限、硬链接与时间戳保持不变",
    `- 直接读取：cd ${location}`,
    `- 搬回原处：${restore}`,
    "- 注意：内部指向原绝对路径的符号链接需要搬回后才能解析",
    ...extra,
    "",
    "资源概况与全部归档见 make space；查找某个路径去了哪里用 make space ACTION=find Q=…",
    "",
  ].join("\n");
}

/** Notes beside build outputs must not look like the output directory itself. */
export const siblingNote = (origin) => origin + "." + NOTE;

export async function writeNote(origin, fields, { sibling = false } = {}) {
  const text = noteText({ origin, ...fields });
  if (sibling) {
    await writeFile(siblingNote(origin), text, { mode: 0o644 });
    return siblingNote(origin);
  }
  await mkdir(origin, { recursive: true });
  await writeFile(path.join(origin, NOTE), text, { mode: 0o644 });
  return path.join(origin, NOTE);
}

async function holders(target) {
  return holdersOf(await scanProcesses(), target);
}

/**
 * Copy `source` to `target` and prove the copy. Returns the listing. The
 * source is copied a second time if it changed during the first pass; a
 * source that keeps changing is in use and is left alone.
 */
async function verifiedCopy(source, target, { timeout = 6 * 3600e3 } = {}) {
  await mkdir(path.dirname(target), { recursive: true });
  const directory = (await lstat(source)).isDirectory();
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = await listTree(source);
    const [command, args] = throttled("rsync", [
      ...RSYNC,
      directory ? source + "/" : source,
      directory ? target + "/" : target,
    ]);
    const copied = await run(command, args, { timeout });
    if (copied.code !== 0)
      throw Error(
        `rsync 失败（${copied.timedOut ? "超时" : copied.code}）：${copied.stderr.trim().split("\n").at(-1)}`,
      );
    const after = await listTree(source);
    if (compareListings(before, after).length) continue;
    const differences = compareListings(before, await listTree(target));
    if (differences.length) throw Error(`副本与源不一致：${differences.slice(0, 3).join("，")}`);
    const flushed = await run("sync", ["-f", target], { timeout: 1800e3 });
    if (flushed.code !== 0)
      throw Error(`数据盘写回失败：${flushed.timedOut ? "超时" : flushed.stderr.trim()}`);
    return before;
  }
  throw Error("复制期间源仍在变化，判定为正在使用");
}

/**
 * Move one object to the data disk. `journal` records progress so a crash
 * between copy and deletion is finished or rolled back on the next run.
 */
export async function migrate({
  source,
  dataRoot,
  category,
  name,
  reason,
  sibling = false,
  space,
  now = Date.now(),
  extra,
}) {
  const target = await targetFor(dataRoot, category, name ?? path.basename(source), now);
  const journal = path.join(space, "migrations", sha(source).slice(0, 16) + ".json");
  const record = { source, target, dataRoot, category, reason, sibling, startedAt: now, phase: "copying" };
  await writeJson(journal, record);
  let listing;
  try {
    listing = await verifiedCopy(source, target);
    const held = await holders(source);
    if (held.length) throw Error(`源仍被使用：进程 ${held.map((p) => p.pid).join("，")}`);
  } catch (error) {
    await removeTree(target).catch(() => {});
    await unlink(journal).catch(absent());
    throw error;
  }
  const files = [...listing.values()].filter((v) => v.startsWith("f:"));
  const bytes = files.reduce((sum, v) => sum + Number(v.split(":")[1]), 0);
  const entry = {
    id: sha(target).slice(0, 8),
    name: path.basename(target),
    origin: source,
    location: target,
    category,
    bytes,
    files: files.length,
    createdAt: new Date(now).toISOString(),
    host: os.hostname(),
    reason,
  };
  if ((await lstat(target)).isDirectory())
    await writeJson(path.join(target, MANIFEST), { ...entry, abi: "docs-space-archive/1" });
  await writeJson(journal, { ...record, phase: "deleting-source", entry });
  await finishMigration({ ...record, entry, extra });
  await unlink(journal).catch(absent());
  return entry;
}

async function finishMigration({ source, dataRoot, sibling, entry, reason, extra }) {
  await removeTree(source);
  await writeNote(
    source,
    { location: entry.location, reason, extra, restore: `make space ACTION=restore NAME=${entry.id}` },
    { sibling },
  );
  await appendIndex(dataRoot, entry);
}

/** Resume or roll back moves interrupted by a crash or a killed process. */
export async function recoverMigrations(space) {
  const directory = path.join(space, "migrations"),
    recovered = [];
  for (const name of await readdir(directory).catch(absent([]))) {
    const file = path.join(directory, name);
    const record = await readFile(file, "utf8")
      .then(JSON.parse)
      .catch(() => null);
    if (!record) {
      await unlink(file).catch(absent());
      continue;
    }
    if (record.phase === "deleting-source") {
      // The copy was proven before this phase began. Whatever is left at the
      // source is deleted only if every remaining entry is identical in the copy;
      // anything newer means someone recreated it, and both are kept.
      let result = "completed";
      if (await lstat(record.source).catch(absent())) {
        const left = await listTree(record.source),
          copy = await listTree(record.target);
        const relevant = [...left].filter(([file]) => file !== NOTE && file !== "");
        if (relevant.every(([file, value]) => copy.get(file) === value)) await finishMigration(record);
        else result = "conflict";
      } else {
        await writeNote(
          record.source,
          {
            location: record.target,
            reason: record.reason,
            restore: `make space ACTION=restore NAME=${record.entry.id}`,
          },
          { sibling: record.sibling },
        );
        await appendIndex(record.dataRoot, record.entry);
      }
      recovered.push({ source: record.source, target: record.target, result });
    } else {
      await removeTree(record.target).catch(() => {});
      recovered.push({ source: record.source, result: "rolled-back" });
    }
    await unlink(file).catch(absent());
  }
  return recovered;
}

/** Same filesystem: a rename is atomic and needs no copy proof. */
async function sameDevice(a, b) {
  const [x, y] = await Promise.all([stat(a), stat(b)]);
  return x.dev === y.dev;
}

/**
 * Gather scattered top-level entries of a data scope under docs-space. The
 * scope keeps one MOVED-TO-DATA-DISK.md that lists every relocation.
 */
export async function consolidate({
  source,
  dataRoot,
  category,
  reason,
  space,
  bytes = null,
  now = Date.now(),
}) {
  await mkdir(path.join(dataRoot, category), { recursive: true });
  const scope = path.dirname(source);
  let entry;
  if (await sameDevice(scope, dataRoot)) {
    const target = await targetFor(dataRoot, category, path.basename(source), now);
    const info = await lstat(source);
    await rename(source, target);
    entry = {
      id: sha(target).slice(0, 8),
      name: path.basename(target),
      origin: source,
      location: target,
      category,
      bytes: info.isDirectory() ? bytes : info.size,
      createdAt: new Date(now).toISOString(),
      host: os.hostname(),
      reason,
    };
    await appendIndex(dataRoot, entry);
  } else {
    entry = await migrate({ source, dataRoot, category, reason, space, now, sibling: true });
    await unlink(siblingNote(source)).catch(absent());
  }
  const note = path.join(scope, NOTE);
  if (!(await lstat(note).catch(absent())))
    await writeFile(
      note,
      "# 本目录下的散落项已归并\n\n每行：时间 原名 → 新位置。全部归档：make space ACTION=archive；查找：make space ACTION=find Q=…\n\n",
      { mode: 0o644 },
    );
  await appendFile(note, `- ${localTime(now)} ${path.basename(source)} → ${entry.location}\n`);
  return entry;
}

/** Compress old diagnostics into one archive on the data disk, then delete them. */
export async function rotateFiles({ base, files, dataRoot, olderThan, reason, now = Date.now() }) {
  const eligible = [];
  const stamps = new Map();
  let bytes = 0;
  for (const name of files) {
    const info = await lstat(path.join(base, name), { bigint: true }).catch(absent());
    if (!info?.isFile() || Number(info.mtimeMs) >= olderThan) continue;
    eligible.push(name);
    stamps.set(name, fileStamp(info));
    bytes += Number(info.size);
  }
  if (!eligible.length) return null;
  const stamp = new Date(now).toISOString().replace(/[-:]/gu, "").slice(0, 15);
  // Registered sites share a data disk and the basename "commands".
  // Reserve a private file before tar opens it, even for simultaneous runs.
  const target = path.join(dataRoot, "diagnostics", `${path.basename(base)}-${stamp}-${randomUUID()}.tar.gz`);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, "", { flag: "wx", mode: 0o600 });
  const [command, args] = throttled("tar", ["--null", "-czf", target, "-C", base, "-T", "-"]);
  const packed = await run(command, args, { timeout: 3600e3, input: eligible.join("\0") + "\0" });
  if (packed.code !== 0) {
    await unlink(target).catch(absent());
    throw Error(`打包失败：${packed.stderr.trim().split("\n").at(-1)}`);
  }
  const listed = await run("tar", ["-tzf", target], { timeout: 1800e3 });
  const names = new Set(listed.stdout.split("\n").filter(Boolean));
  const missing = eligible.filter((name) => !names.has(name));
  if (listed.code !== 0 || missing.length) {
    await unlink(target).catch(absent());
    throw Error("归档校验失败");
  }
  const entry = {
    id: sha(target).slice(0, 16),
    name: path.basename(target),
    origin: base,
    location: target,
    category: "diagnostics",
    bytes,
    files: eligible.length,
    createdAt: new Date(now).toISOString(),
    host: os.hostname(),
    reason,
    kind: "tar.gz",
  };
  // The archive and its lookup record must both survive before originals
  // can be retired. A failed write-back leaves the source files available.
  try {
    await appendIndex(dataRoot, entry);
  } catch (error) {
    await unlink(target).catch(absent());
    throw error;
  }
  const flushed = await run("sync", ["-f", target], { timeout: 600e3 });
  if (flushed.code !== 0)
    throw Error(`诊断归档写回失败：${flushed.timedOut ? "超时" : flushed.stderr.trim()}`);
  const held = new Set((await holders(base)).flatMap((process) => process.paths));
  let released = 0;
  for (const name of eligible) {
    const file = path.join(base, name);
    if (held.has(file)) continue;
    const info = await lstat(file, { bigint: true }).catch(absent());
    if (!info?.isFile() || fileStamp(info) !== stamps.get(name)) continue;
    await unlink(file);
    released += Number(info.size);
  }
  return { ...entry, bytes: released };
}

/** Bring an archive back to where it came from. */
export async function restore(entry, { to } = {}) {
  const origin = to ?? entry.origin,
    location = entry.location;
  if (entry.kind === "tar.gz") {
    await mkdir(origin, { recursive: true });
    const unpacked = await run("tar", ["-xzf", location, "-C", origin, "--skip-old-files"], {
      timeout: 3600e3,
    });
    if (unpacked.code !== 0) throw Error(`解包失败：${unpacked.stderr.trim()}`);
    await appendIndex(entry.root, {
      id: entry.id,
      location,
      restoredAt: new Date().toISOString(),
      restoredTo: origin,
      kept: true,
    });
    return { origin, kept: true };
  }
  const stub = path.join(origin, NOTE),
    sibling = siblingNote(origin);
  const existing = await lstat(origin).catch(absent());
  if (existing) {
    const names = existing.isDirectory() ? await readdir(origin) : null;
    if (!(names?.length === 1 && names[0] === NOTE))
      throw Error(`原位置已有内容：${origin}；用 TO=… 指定其他位置`);
    await unlink(stub);
    await rmdir(origin);
  }
  try {
    await verifiedCopy(location, origin);
  } catch (error) {
    await removeTree(origin).catch(() => {});
    if (existing)
      await writeNote(origin, {
        location,
        reason: "搬回失败后恢复说明",
        restore: `make space ACTION=restore NAME=${entry.id}`,
      });
    throw error;
  }
  await unlink(path.join(origin, MANIFEST)).catch(absent());
  await unlink(sibling).catch(absent());
  await removeTree(location);
  await appendIndex(entry.root, {
    id: entry.id,
    location,
    restoredAt: new Date().toISOString(),
    restoredTo: origin,
  });
  return { origin, kept: false };
}

/** Permanent deletion of archives a person selected. */
export async function deleteArchive(entry) {
  if (await lstat(entry.location).catch(absent())) await removeTree(entry.location);
  await appendIndex(entry.root, {
    id: entry.id,
    location: entry.location,
    deletedAt: new Date().toISOString(),
  });
}
