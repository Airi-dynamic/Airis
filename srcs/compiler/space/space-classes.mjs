/**
 * What every docs-related object on the host is and what should happen to it.
 * Each scanner returns candidates: facts (size, newest write, holders,
 * evidence) plus one decision. Decisions depend only on those facts and the
 * disk level, so an observing pass and an applying pass agree.
 */
import path from "node:path";
import { lstat, readFile, readdir, readlink, stat } from "node:fs/promises";
import { processIsAlive, commandOutputLockName } from "../../platform/build-lock.mjs";
import { activeLeaseFor } from "./space-leases.mjs";
import {
  browserTrees,
  descendants,
  exposed,
  holdersOf,
  placeholderKind,
  previewDirectory,
} from "./space-processes.mjs";
import {
  DAY,
  HOUR,
  MINUTE,
  MiB,
  NOTE,
  absent,
  beneathPath,
  formatAge,
  run,
  sha,
  writeJson,
} from "./space-util.mjs";

/** Top-level `.cache` entries written by the compiler and its maintenance. */
export const OWNED_CACHE = new Set([
  "command-inputs",
  "disk-artifacts",
  "make",
  "native-sources",
  "releases",
  "resource-build-tests",
  "semantic-evidence",
  "semantic-inputs",
  "semantic-proofs",
  "site",
  "toolchains",
  "tmp",
]);
/** `.cache/site` entries the build owns; anything else there is foreign. */
export const OWNED_SITE = new Set([
  "audits",
  "authoring-mirrors-v2.json",
  "authoring-state.json",
  "check-markdown-source",
  "client-artifacts",
  "compiler",
  "compiler-dev",
  "compiler-native",
  "dependencies",
  "detached-output-retirements",
  "diagnostics",
  "disk-leases",
  "disk-reservations",
  "disk-stage-history",
  "document-previews",
  "eslint",
  "eval-coverage",
  "gc-stamp",
  "generated",
  "install-cli.sh",
  "node_modules",
  "output-retirements",
  "pi",
  "playground",
  "projects",
  "runtime",
  "semantic-batches",
  "semantic-command-retirements",
  "semantic-commands",
  "semantic-transition",
  "source-maintenance",
  "symbols",
  "uninstall-cli.sh",
  "use-stamps",
  "workspace-maintenance.json",
]);
/** Ignored paths a docs checkout regenerates; anything else ignored is data. */
const GENERATED_IGNORED = new Set([
  "node_modules/",
  "srcs/node_modules/",
  "dist/",
  ".astro/",
  "srcs/.astro/",
]);
/** Editor, agent and system entries in shared temporary roots are never ours to judge. */
const PROTECTED_TMP =
  /^(?:code-|mcp-|claude|codex|vscode|node-compile-cache|v8-compile-cache|\.X|\.ICE|\.font-unix|\.Test-unix|\.XIM|systemd-|ssh-|tmux-|npm-|yarn|pyright|tsx-|jiti|go-build|gopls|hsperfdata|pip-|uv-|clr-debug|dotnet-|\.s\.PGSQL|krb5)/u;
const BUILTIN_TMP = [
  "page-cache",
  "reader-reviewed-merge",
  ".org.chromium.Chromium.",
  "puppeteer_dev_chrome_profile-",
  "python-git-source-test",
  "astro-inputs",
  "positionless-file",
  "build-skip",
  "frozen-sweep",
  "compiler-dev-server",
  "docs-test-cli-",
  "docs-test-run-",
  "airi-theme-bench-",
];
const BUILTIN_TMP_PATTERNS = [/^docs-.*\.log$/u, /^nav.*-trace.*\.png$/u];
const DATED = /(?:^|[-_.])20\d{6}(?:$|[-_.])/u;
const MKDTEMP = /-[A-Za-z0-9_]{6}$/u;
const DATA_KEEP = /^(?:docs-space|docs-resources|rescue-.*|MOVED-TO-DATA-DISK\.md)$/u;

export const CLASS_LABEL = {
  "compiler-orphan": "孤儿编译命名空间",
  "runtime-alias": "runtime 别名",
  "gc-report": "输入回收报告",
  "output-pin": "一次性输出输入钉",
  "stale-lock": "过期锁",
  "runtime-residue": "测试/运行残留",
  "doc-sync": "文档同步草稿",
  experiment: "实验目录",
  stub: "迁移说明",
  release: "发布快照",
  diagnostics: "命令诊断日志",
  "worktree-copy": "docs 副本",
  "tmp-residue": "临时目录残留",
  toolchain: "工具链缓存",
  "data-scatter": "数据盘散落项",
  preview: "静态预览",
  browser: "孤儿浏览器",
  placeholder: "占位进程",
  exposed: "对外监听",
  "owned-unknown": "未登记缓存",
  shm: "共享内存",
  dist: "构建产物",
};
export const ACTION_LABEL = {
  unlink: "删除",
  remove: "删除",
  "release-lock": "释放",
  "retire-namespace": "回收",
  migrate: "迁移",
  consolidate: "归并",
  rotate: "归档",
  "retire-worktree": "退役",
  stop: "停止",
  "clear-go": "清理",
  report: "关注",
  keep: "保留",
};

/** Retention windows tighten as free space falls; rank 0 green … 3 red. */
export function thresholds(rank) {
  return {
    experimentIdle: rank >= 2 ? 6 * HOUR : rank === 1 ? DAY : 3 * DAY,
    referenceWindow: rank >= 2 ? 6 * HOUR : DAY,
    tmpKnown: rank >= 2 ? 6 * HOUR : DAY,
    tmpUnknown: 7 * DAY,
    residue: rank >= 2 ? 6 * HOUR : DAY,
    worktreeIdle: rank >= 2 ? 2 * DAY : 7 * DAY,
    releaseKeep: 3,
    migrateReleases: rank >= 1,
    clearToolchains: rank >= 2,
    stub: 30 * DAY,
    gcReport: 7 * DAY,
    diagnosticsDays: 7,
    diagnosticsBytes: 500 * MiB,
    migrateMinimum: rank >= 1 ? MiB : 16 * MiB,
    previewTtl: DAY,
    placeholderTtl: DAY,
    browserOrphan: 30 * MINUTE,
  };
}

/** `intent` is what a person selecting the item by id would get, even while it is kept. */
export const candidate = (fields) => ({
  id: sha(fields.class + "\0" + fields.path).slice(0, 8),
  evidence: [],
  due: false,
  bytes: null,
  newest: null,
  intent: fields.action,
  ...fields,
});

/** Paths in use: open files, cwd, path arguments, and bound unix sockets. */
export function holding(ctx, target) {
  const found = holdersOf(ctx.processes, target).map((p) => `进程 ${p.pid} ${p.comm}`);
  for (const socket of ctx.unix)
    if (beneathPath(target, socket)) {
      found.push(`套接字 ${path.basename(socket)}`);
      break;
    }
  return found;
}

const entries = (directory) =>
  readdir(directory, { withFileTypes: true }).catch((error) =>
    ["ENOENT", "ENOTDIR", "EACCES"].includes(error.code) ? [] : Promise.reject(error),
  );
const kindOf = (dirent) =>
  dirent.isDirectory() ? "dir" : dirent.isSymbolicLink() ? "link" : dirent.isFile() ? "file" : "special";

/**
 * Manual experiment directories: retained while anything shows intent (lease,
 * holder, recent write, recent session reference), migrated once idle.
 */
export async function decideExperiment(ctx, entry) {
  const t = ctx.limits,
    c = candidate({ class: "experiment", action: "migrate", category: "experiments", ...entry });
  const lease = activeLeaseFor(ctx.leases, entry.path);
  if (lease)
    c.evidence.push(
      lease.expiresAt ? `租约到 ${new Date(lease.expiresAt).toISOString().slice(0, 16)}` : "租约（不过期）",
    );
  c.evidence.push(...holding(ctx, entry.path));
  const size = await ctx.measure(entry.path);
  Object.assign(c, { bytes: size?.bytes ?? null, newest: size?.newest ?? null });
  if (c.newest != null && ctx.now - c.newest < t.experimentIdle)
    c.evidence.push(`最近写入 ${formatAge(ctx.now - c.newest)}前`);
  if (!c.evidence.length && (await ctx.references(entry.name, t.referenceWindow)))
    c.evidence.push("近期会话提到");
  if (c.evidence.length) return { ...c, action: "keep", reason: c.evidence.join("，") };
  if (c.bytes == null) return { ...c, action: "keep", reason: size?.pending ? "大小测量中" : "无法测量" };
  if (c.bytes < t.migrateMinimum) return { ...c, action: "keep", reason: "体积小" };
  if (!ctx.dataRoot) return { ...c, action: "report", reason: "数据盘不可用，暂不迁移" };
  return { ...c, due: true, reason: `闲置 ${formatAge(ctx.now - c.newest)}` };
}

async function isStub(directory) {
  const names = await readdir(directory).catch(() => null);
  return names?.length === 1 && names[0] === NOTE;
}

/** A directory holding only the note, or a sibling `<name>.MOVED-TO-DATA-DISK.md`. */
async function decideStub(ctx, entry) {
  const info = await stat(entry.kind === "file" ? entry.path : path.join(entry.path, NOTE)).catch(absent());
  const age = info ? ctx.now - info.mtimeMs : 0;
  const c = candidate({ class: "stub", ...entry, bytes: 4096, newest: info?.mtimeMs ?? null });
  return age > ctx.limits.stub
    ? { ...c, action: "remove", due: true, reason: `说明已保留 ${formatAge(age)}；索引仍可查` }
    : { ...c, action: "keep", reason: "迁移说明" };
}

/** `.cache/*` and `.audit/*`: everything not owned by the build is an experiment. */
export async function scanRepositoryWorkspaces(ctx) {
  const out = [];
  for (const [parent, prefix] of [
    [path.join(ctx.repo, ".cache"), ""],
    [path.join(ctx.repo, ".audit"), "audit-"],
  ]) {
    for (const dirent of await entries(parent)) {
      if (!prefix && OWNED_CACHE.has(dirent.name)) continue;
      if (!prefix && DOC_SYNC_COPY.test(dirent.name)) continue; // scanDocSync
      const file = path.join(parent, dirent.name),
        kind = kindOf(dirent);
      if (kind === "link" || kind === "special") continue;
      const entry = {
        scope: prefix ? "audit" : "cache",
        path: file,
        name: dirent.name,
        kind,
        dataName: prefix + dirent.name,
      };
      if (kind === "file" && dirent.name.endsWith("." + NOTE)) {
        out.push(await decideStub(ctx, entry));
        continue;
      }
      out.push(
        kind === "dir" && (await isStub(file))
          ? await decideStub(ctx, entry)
          : await decideExperiment(ctx, entry),
      );
    }
  }
  return out;
}

/** `.cache/site`: foreign entries, stale admission locks, runtime leftovers. */
export async function scanSiteCache(ctx) {
  const site = path.join(ctx.repo, ".cache/site"),
    out = [];
  for (const dirent of await entries(site)) {
    const name = dirent.name,
      file = path.join(site, name),
      kind = kindOf(dirent);
    if (OWNED_SITE.has(name) || /^content-sharing\.sqlite(?:-wal|-shm|-journal)?$/u.test(name)) continue;
    if (name === "doc-sync" || DOC_SYNC_COPY.test(name)) continue; // scanDocSync
    if (/^command-output-.+\.lock$/u.test(name) && kind === "file") {
      const owner = await readFile(file, "utf8")
        .then(JSON.parse)
        .catch(() => null);
      const c = candidate({ class: "stale-lock", scope: "site", path: file, name, kind, bytes: 0 });
      out.push(
        owner && Number.isInteger(owner.pid) && processIsAlive(owner.pid)
          ? { ...c, action: "keep", reason: `持有者 ${owner.pid} 仍在运行` }
          : { ...c, action: "release-lock", due: true, reason: `持有者 ${owner?.pid ?? "未知"} 已退出` },
      );
      continue;
    }
    if (/\.lock(?:\.reclaim)?$|\.owner-.*\.tmp$/u.test(name)) continue;
    if (kind !== "dir" && kind !== "file") continue;
    const entry = { scope: "site", path: file, name, kind, dataName: "site-" + name };
    if (residueName(ctx, name)) {
      out.push(await decideResidue(ctx, entry));
      continue;
    }
    if (!DATED.test(name) && (await ctx.sourceMentions(name)))
      out.push(
        candidate({
          class: "owned-unknown",
          action: "report",
          ...entry,
          reason: "源码提到此名字但未登记为构建缓存",
        }),
      );
    else out.push(await decideExperiment(ctx, entry));
  }
  return out;
}

const residueName = (ctx, name) =>
  name.startsWith("symbol-test-runtime-") ||
  (MKDTEMP.test(name) && ctx.prefixes.some((prefix) => name.startsWith(prefix)));

/** Dated or renamed doc-sync copies (`doc-sync-20261209`, `doc-sync-production-*`). */
const DOC_SYNC_COPY = /^doc-sync-(?!repair$)/u;
const DOC_SYNC_TRANSACTION = /^[0-9a-f]{64}$/u;
const DOC_SYNC_BUILD = /^build(?:-site)?$/u;

/**
 * doc-sync check output is a draft: per-transaction reports and the
 * collection's check build, regenerated by the next sync run. Each collection
 * keeps its newest transaction; everything else idle for a day goes, as do
 * dated copies of the whole tree.
 */
export async function scanDocSync(ctx) {
  const out = [];
  const limit = ctx.limits.residue;
  const decide = async (entry, keepReason) => {
    const c = candidate({ class: "doc-sync", action: "remove", ...entry });
    const size = await ctx.measure(entry.path);
    Object.assign(c, { bytes: size?.bytes ?? null, newest: size?.newest ?? null });
    const held = holding(ctx, entry.path);
    if (held.length) return { ...c, action: "keep", evidence: held, reason: held.join("，") };
    if (keepReason) return { ...c, action: "keep", reason: keepReason };
    if (c.newest == null) return { ...c, action: "keep", reason: "大小测量中" };
    if (ctx.now - c.newest < limit)
      return { ...c, action: "keep", reason: `最近写入 ${formatAge(ctx.now - c.newest)}前` };
    return { ...c, due: true, reason: `${formatAge(ctx.now - c.newest)}未写入；下次同步重新生成` };
  };
  const walk = async (directory, depth) => {
    const transactions = [];
    for (const dirent of await entries(directory)) {
      if (!dirent.isDirectory()) continue;
      const file = path.join(directory, dirent.name);
      const entry = { scope: "doc-sync", path: file, name: dirent.name, kind: "dir" };
      if (DOC_SYNC_TRANSACTION.test(dirent.name))
        transactions.push({ entry, mtime: (await stat(file).catch(absent()))?.mtimeMs ?? 0 });
      else if (DOC_SYNC_BUILD.test(dirent.name)) out.push(await decide(entry));
      else if (depth < 3) await walk(file, depth + 1);
    }
    transactions.sort((a, b) => b.mtime - a.mtime);
    for (const [index, { entry }] of transactions.entries())
      out.push(await decide(entry, index === 0 ? "本集合最新一次同步记录" : null));
  };
  await walk(path.join(ctx.repo, ".cache/site/doc-sync"), 0);
  for (const parent of [path.join(ctx.repo, ".cache"), path.join(ctx.repo, ".cache/site")])
    for (const dirent of await entries(parent))
      if (DOC_SYNC_COPY.test(dirent.name) && dirent.isDirectory())
        out.push(
          await decide({
            scope: "doc-sync",
            path: path.join(parent, dirent.name),
            name: dirent.name,
            kind: "dir",
          }),
        );
  return out;
}

async function decideResidue(ctx, entry, limit = ctx.limits.residue) {
  const c = candidate({ class: "runtime-residue", action: "remove", ...entry });
  const size = await ctx.measure(entry.path);
  Object.assign(c, { bytes: size?.bytes ?? null, newest: size?.newest ?? null });
  const held = holding(ctx, entry.path);
  if (held.length) return { ...c, action: "keep", evidence: held, reason: held.join("，") };
  if (c.newest == null) return { ...c, action: "keep", reason: "大小测量中" };
  if (ctx.now - c.newest < limit)
    return { ...c, action: "keep", reason: `最近写入 ${formatAge(ctx.now - c.newest)}前` };
  return { ...c, due: true, reason: `进程已结束且 ${formatAge(ctx.now - c.newest)}未写入` };
}

/** Integration-test scratch under `.cache/resource-build-tests`. */
export async function scanTestScratch(ctx) {
  const parent = path.join(ctx.repo, ".cache/resource-build-tests"),
    out = [];
  for (const dirent of await entries(parent)) {
    const kind = kindOf(dirent);
    if (kind === "dir" || kind === "file")
      out.push(
        await decideResidue(ctx, {
          scope: "cache",
          path: path.join(parent, dirent.name),
          name: dirent.name,
          kind,
        }),
      );
  }
  return out;
}

/**
 * command-inputs residue the snapshot GC never collects: `runtime-*` aliases
 * no build holds (one per output, so each preview or probe adds one) and
 * week-old GC receipts. A running build holds `<alias>.lock`; the next build
 * of that output recreates the alias.
 */
export async function scanCommandInputs(ctx) {
  const directory = path.join(ctx.repo, ".cache/command-inputs"),
    out = [];
  const names = new Set((await entries(directory)).map((d) => d.name));
  for (const name of names) {
    const file = path.join(directory, name);
    // Builds name the alias by output digest (`runtime-<16 hex>`), older ones
    // by pid. Either way the next build of that output recreates it.
    const alias = /^runtime-(?:(\d+)|([0-9a-f]{16}))$/u.exec(name);
    if (alias) {
      const info = await lstat(file).catch(absent());
      if (!info?.isSymbolicLink()) continue;
      const pid = alias[1] ? Number(alias[1]) : null;
      const target = await readlink(file).catch(() => null);
      const c = candidate({
        class: "runtime-alias",
        scope: "command-inputs",
        path: file,
        name,
        kind: "link",
        bytes: 0,
        newest: info.mtimeMs,
        target,
      });
      const held = holding(ctx, file);
      const dangling = target != null && !(await stat(file).catch(absent()));
      const idle = ctx.now - info.mtimeMs;
      if ((pid != null && processIsAlive(pid)) || names.has(name + ".lock"))
        out.push({ ...c, action: "keep", reason: "构建仍在使用" });
      else if (held.length) out.push({ ...c, action: "keep", evidence: held, reason: held.join("，") });
      else if (dangling) out.push({ ...c, action: "unlink", due: true, reason: "指向的快照已回收" });
      else if (idle > ctx.limits.residue)
        out.push({
          ...c,
          action: "unlink",
          due: true,
          reason: `${formatAge(idle)}未用；下次构建自动重建`,
        });
      else out.push({ ...c, action: "keep", reason: `最近使用 ${formatAge(idle)}前` });
      continue;
    }
    if (/^gc-\d+(?:-committed)?\.json$/u.test(name)) {
      const info = await lstat(file).catch(absent());
      if (!info?.isFile()) continue;
      const c = candidate({
        class: "gc-report",
        scope: "command-inputs",
        path: file,
        name,
        kind: "file",
        bytes: info.size,
        newest: info.mtimeMs,
      });
      out.push(
        ctx.now - info.mtimeMs > ctx.limits.gcReport
          ? { ...c, action: "unlink", due: true, reason: `${formatAge(ctx.now - info.mtimeMs)}前的回收报告` }
          : { ...c, action: "keep", reason: "一周内的回收报告" },
      );
    }
  }
  out.push(...(await scanOutputPins(ctx, path.join(directory, "output-pins"))));
  return out;
}

/**
 * Every preview, probe or review build pins its input snapshot, and that
 * snapshot's base chain, for as long as its output directory exists. Nobody
 * deletes those outputs, so one-off builds kept ~57G of snapshots alive. A pin
 * for an output nothing has rebuilt or used within the preview window goes;
 * the output stays readable and its next build is an ordinary cache miss.
 * Publication slots, `dist`, registered sites and in-flight transactions keep
 * theirs.
 */
async function scanOutputPins(ctx, directory) {
  const site = path.join(ctx.repo, ".cache/site"),
    owned = new Set(["publication", "publication-pre"].map((name) => path.join(site, name)));
  owned.add(path.join(ctx.repo, "dist"));
  const out = [];
  for (const dirent of await entries(directory)) {
    if (!dirent.isFile() || !/^[0-9a-f]{64}\.json$/u.test(dirent.name)) continue;
    const file = path.join(directory, dirent.name);
    const info = await lstat(file).catch(absent());
    const record = await readFile(file, "utf8")
      .then(JSON.parse)
      .catch(() => null);
    const output = (record?.abi === "command-output-input-pin/2" ? record.retained?.at(-1) : record)?.output;
    if (!info?.isFile() || typeof output !== "string") continue;
    const c = candidate({
      class: "output-pin",
      scope: "command-inputs",
      path: file,
      name: output,
      kind: "file",
      bytes: info.size,
      newest: info.mtimeMs,
      output,
    });
    const lock = path.join(site, commandOutputLockName(output));
    const slot = await lstat(output).catch(absent());
    const receipt = await lstat(path.join(output, ".command-build.json")).catch(absent());
    const idle = ctx.now - Math.max(info.mtimeMs, receipt?.mtimeMs ?? 0, slot?.mtimeMs ?? 0);
    const held = holding(ctx, output);
    if (owned.has(output) || output.includes(`${path.sep}registered-sites${path.sep}`))
      out.push({ ...c, action: "keep", reason: "发布槽位" });
    else if (record.preparation) out.push({ ...c, action: "keep", reason: "事务准备中" });
    else if (await lstat(lock).catch(absent())) out.push({ ...c, action: "keep", reason: "构建仍在使用" });
    else if (held.length) out.push({ ...c, action: "keep", evidence: held, reason: held.join("，") });
    else if (!slot || slot.isSymbolicLink())
      out.push({ ...c, action: "unlink", due: true, reason: "输出已删除或改为链接" });
    else if (idle > ctx.limits.previewTtl)
      out.push({
        ...c,
        action: "unlink",
        due: true,
        reason: `${formatAge(idle)}未用的一次性输出；下次构建按缓存未命中重建`,
      });
    else out.push({ ...c, action: "keep", reason: `最近使用 ${formatAge(idle)}前` });
  }
  return out;
}

/** Compiler namespaces whose recorded output directory no longer exists. */
export async function scanCompilerNamespaces(ctx) {
  const directory = path.join(ctx.repo, ".cache/site/compiler"),
    out = [];
  for (const dirent of await entries(directory)) {
    if (!dirent.isDirectory() || !/^[0-9a-f]{16}$/u.test(dirent.name)) continue;
    const file = path.join(directory, dirent.name);
    const state = await readFile(path.join(file, "state.json"), "utf8")
      .then(JSON.parse)
      .catch(() => null);
    const output = state?.commandInputs?.output;
    if (typeof output !== "string" || sha(output).slice(0, 16) !== dirent.name) continue;
    if (await lstat(output).catch(absent())) continue;
    const c = candidate({
      class: "compiler-orphan",
      scope: "compiler",
      path: file,
      name: dirent.name,
      kind: "dir",
      output,
    });
    const size = await ctx.measure(file);
    Object.assign(c, { bytes: size?.bytes ?? null, newest: size?.newest ?? null });
    const held = holding(ctx, file);
    out.push(
      held.length
        ? { ...c, action: "keep", evidence: held, reason: held.join("，") }
        : { ...c, action: "retire-namespace", due: true, reason: `输出 ${output} 已不存在` },
    );
  }
  return out;
}

/** Sealed releases: the newest three stay; older ones move when space is short. */
export async function scanReleases(ctx) {
  const directory = path.join(ctx.repo, ".cache/releases"),
    out = [];
  const releases = [];
  for (const dirent of await entries(directory)) {
    if (!dirent.isDirectory()) continue;
    const file = path.join(directory, dirent.name);
    releases.push({ file, name: dirent.name, mtime: (await stat(file)).mtimeMs });
  }
  releases.sort((a, b) => b.mtime - a.mtime);
  for (const [index, release] of releases.entries()) {
    const c = candidate({
      class: "release",
      scope: "releases",
      path: release.file,
      name: release.name,
      kind: "dir",
      category: "releases",
      dataName: release.name,
      newest: release.mtime,
      intent: "migrate",
    });
    const size = await ctx.measure(release.file);
    c.bytes = size?.bytes ?? null;
    const held = holding(ctx, release.file);
    if (index < ctx.limits.releaseKeep)
      out.push({ ...c, action: "keep", reason: `最新 ${ctx.limits.releaseKeep} 个之一` });
    else if (held.length) out.push({ ...c, action: "keep", evidence: held, reason: held.join("，") });
    else if (!ctx.limits.migrateReleases) out.push({ ...c, action: "keep", reason: "空间充足时保留在原处" });
    else if (!ctx.dataRoot) out.push({ ...c, action: "report", reason: "数据盘不可用" });
    else
      out.push({
        ...c,
        action: "migrate",
        due: true,
        reason: `第 ${index + 1} 新的发布；输入钉住随迁移自动解除`,
      });
  }
  return out;
}

/** Command diagnostics: newest seven days within 500 MiB stay; older ones are archived. */
export async function scanDiagnostics(ctx) {
  const base = path.join(ctx.repo, ".cache/site/diagnostics"),
    commands = path.join(base, "commands"),
    held = new Set(ctx.processes.flatMap((process) => process.paths));
  const runs = new Map(),
    loose = [];
  for (const dirent of await entries(commands)) {
    if (!dirent.isFile()) continue;
    const key = /^(\d{8}-\d{6}-[0-9a-f]+)/u.exec(dirent.name)?.[1] ?? dirent.name;
    const info = await lstat(path.join(commands, dirent.name)).catch(absent());
    if (!info) continue;
    const run = runs.get(key) ?? { key, files: [], bytes: 0, newest: 0 };
    run.files.push(dirent.name);
    run.bytes += info.size;
    run.newest = Math.max(run.newest, info.mtimeMs);
    runs.set(key, run);
  }
  for (const dirent of await entries(base)) {
    if (!dirent.isFile()) continue;
    const info = await lstat(path.join(base, dirent.name)).catch(absent());
    if (info && !held.has(path.join(base, dirent.name)))
      loose.push({ name: dirent.name, bytes: info.size, newest: info.mtimeMs });
  }
  const ordered = [...runs.values()].sort((a, b) => b.newest - a.newest),
    t = ctx.limits;
  let kept = 0,
    keptBytes = 0;
  const archive = [];
  for (const run of ordered) {
    const recent = ctx.now - run.newest < t.diagnosticsDays * DAY,
      busy =
        ctx.now - run.newest < 10 * MINUTE || run.files.some((name) => held.has(path.join(commands, name)));
    if (busy || (recent && keptBytes + run.bytes <= t.diagnosticsBytes)) {
      kept++;
      keptBytes += run.bytes;
    } else archive.push(run);
  }
  const groups = [];
  if (archive.length)
    groups.push({
      base: commands,
      files: archive.flatMap((r) => r.files),
      bytes: archive.reduce((s, r) => s + r.bytes, 0),
      newest: Math.max(...archive.map((r) => r.newest)),
      runs: archive.length,
    });
  const oldLoose = loose.filter((f) => ctx.now - f.newest > t.diagnosticsDays * DAY);
  if (oldLoose.length)
    groups.push({
      base,
      files: oldLoose.map((f) => f.name),
      bytes: oldLoose.reduce((s, f) => s + f.bytes, 0),
      newest: Math.max(...oldLoose.map((f) => f.newest)),
      runs: oldLoose.length,
    });
  return groups.map((group) => {
    const c = candidate({
      class: "diagnostics",
      scope: "diagnostics",
      path: group.base,
      name: path.basename(group.base),
      kind: "files",
      bytes: group.bytes,
      newest: group.newest,
      files: group.files,
    });
    return ctx.dataRoot
      ? {
          ...c,
          action: "rotate",
          due: true,
          reason: `${group.runs} 组超出 ${t.diagnosticsDays} 天或 ${t.diagnosticsBytes / MiB}M；压缩后移到数据盘（保留 ${kept} 组）`,
        }
      : { ...c, action: "report", reason: "数据盘不可用，暂不归档" };
  });
}

/** Docs-owned leftovers in shared temporary roots. */
export async function scanTemporary(ctx) {
  const out = [];
  for (const root of ctx.config.temporaryRoots) {
    if (!ctx.healthy(root)) continue;
    let shm = 0;
    for (const dirent of await entries(root)) {
      const file = path.join(root, dirent.name),
        info = await lstat(file).catch(absent());
      if (!info || info.uid !== ctx.uid) continue;
      const kind = kindOf(dirent);
      if (kind === "special" || PROTECTED_TMP.test(dirent.name)) continue;
      const known =
        ctx.prefixes.some((prefix) => dirent.name.startsWith(prefix)) ||
        BUILTIN_TMP_PATTERNS.some((pattern) => pattern.test(dirent.name));
      const entry = { scope: root === "/dev/shm" ? "shm" : "tmp", path: file, name: dirent.name, kind };
      const c = await decideResidue(ctx, entry, known ? ctx.limits.tmpKnown : ctx.limits.tmpUnknown);
      shm += root === "/dev/shm" ? (c.bytes ?? 0) : 0;
      out.push({
        ...c,
        class: "tmp-residue",
        known,
        id: sha("tmp-residue\0" + file).slice(0, 8),
        reason: c.due ? `${known ? "docs 工具" : "未识别"}临时项，${c.reason}` : c.reason,
      });
    }
    if (root === "/dev/shm" && ctx.memory?.total && shm > 0.15 * ctx.memory.total)
      out.push(
        candidate({
          class: "shm",
          action: "report",
          scope: "shm",
          path: root,
          name: "shm",
          kind: "dir",
          bytes: shm,
          reason: `共享内存占用超过内存的 15%`,
        }),
      );
  }
  return out;
}

/** Inspect a docs checkout copy: dirty state, extra ignored data, merge status. */
export async function inspectCopy(ctx, directory) {
  const git = (...args) => run("git", ["-C", directory, ...args], { timeout: 30e3 });
  const status = await git("status", "--porcelain=v1", "--ignored=matching", "--untracked-files=normal");
  if (status.code !== 0)
    return { error: status.timedOut ? "git status 超时" : status.stderr.trim().split("\n")[0] };
  const lines = status.stdout.split("\n").filter(Boolean);
  // A worktree's node_modules is often a symlink to the primary checkout; git
  // reports it untracked because `node_modules/` only ignores directories.
  const dirty = lines.filter(
    (line) =>
      !line.startsWith("!! ") &&
      !(line.startsWith("?? ") && GENERATED_IGNORED.has(line.slice(3).replace(/\/?$/u, "/"))),
  ).length;
  const extra = [];
  for (const line of lines.filter((l) => l.startsWith("!! ")).map((l) => l.slice(3))) {
    if (GENERATED_IGNORED.has(line)) continue;
    if (line === ".cache/") {
      for (const name of await readdir(path.join(directory, ".cache")).catch(() => []))
        if (!OWNED_CACHE.has(name)) extra.push(".cache/" + name);
      continue;
    }
    extra.push(line);
  }
  const head = (await git("rev-parse", "HEAD")).stdout.trim();
  const branch = (await git("rev-parse", "--abbrev-ref", "HEAD")).stdout.trim();
  const common = path.resolve(directory, (await git("rev-parse", "--git-common-dir")).stdout.trim());
  const linked = path.dirname(common) !== directory;
  const worktrees = (await git("worktree", "list", "--porcelain")).stdout
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => l.slice(9))
    .filter((p) => p !== directory && p !== path.dirname(common));
  const dependents = [];
  for (const other of worktrees) if (await lstat(other).catch(absent())) dependents.push(other);
  let merged = false;
  if (/^[0-9a-f]{40}$/u.test(head)) {
    const known = await run("git", ["-C", ctx.repo, "cat-file", "-e", head + "^{commit}"], { timeout: 10e3 });
    merged =
      known.code === 0 &&
      (await run("git", ["-C", ctx.repo, "merge-base", "--is-ancestor", head, "HEAD"], { timeout: 30e3 }))
        .code === 0;
  }
  return { dirty, extra, head, branch, merged, linked, common, dependents };
}

/** `~/docs-*` copies and backups next to the primary checkout. */
export async function scanHomeCopies(ctx) {
  const out = [];
  for (const dirent of await entries(ctx.home)) {
    const file = path.join(ctx.home, dirent.name);
    if (!dirent.isDirectory() || !/^docs[-_.]/u.test(dirent.name) || file === ctx.repo) continue;
    const entry = { scope: "home", path: file, name: dirent.name, kind: "dir", dataName: dirent.name };
    if (!(await lstat(path.join(file, ".git")).catch(absent()))) {
      out.push((await isStub(file)) ? await decideStub(ctx, entry) : await decideExperiment(ctx, entry));
      continue;
    }
    const c = candidate({ class: "worktree-copy", category: "worktrees", intent: "migrate", ...entry });
    const size = await ctx.measure(file);
    Object.assign(c, { bytes: size?.bytes ?? null, newest: size?.newest ?? null });
    c.evidence.push(...holding(ctx, file));
    const lease = activeLeaseFor(ctx.leases, file);
    if (lease) c.evidence.push("租约");
    if (c.newest != null && ctx.now - c.newest < ctx.limits.worktreeIdle)
      c.evidence.push(`最近写入 ${formatAge(ctx.now - c.newest)}前`);
    if (c.evidence.length) {
      out.push({ ...c, action: "keep", reason: c.evidence.join("，") });
      continue;
    }
    if (c.newest == null) {
      out.push({ ...c, action: "keep", reason: "大小测量中" });
      continue;
    }
    const copy = await ctx.cached("copy:" + file, c.newest, () => inspectCopy(ctx, file));
    c.copy = copy;
    if (copy.error) out.push({ ...c, action: "report", reason: copy.error });
    else if (copy.dependents.length)
      out.push({ ...c, action: "keep", reason: `其他工作树依赖它：${copy.dependents.join("，")}` });
    else if (!copy.dirty && !copy.extra.length && copy.merged)
      out.push({
        ...c,
        action: "retire-worktree",
        due: true,
        reason: `干净且 ${copy.branch}@${copy.head.slice(0, 8)} 已并入主仓库`,
      });
    else if (!ctx.dataRoot) out.push({ ...c, action: "report", reason: "数据盘不可用" });
    else
      out.push({
        ...c,
        action: "migrate",
        due: true,
        reason: [
          `闲置 ${formatAge(ctx.now - c.newest)}`,
          copy.dirty && `${copy.dirty} 处未提交改动`,
          copy.extra.length && `${copy.extra.length} 项忽略数据`,
          !copy.merged && "提交未并入主仓库",
        ]
          .filter(Boolean)
          .join("，"),
      });
  }
  return out;
}

/** Toolchain caches docs builds fill: Go build cache, superseded browsers, backups. */
export async function scanToolchains(ctx) {
  const cache = path.join(ctx.home, ".cache"),
    out = [];
  const goBuild = path.join(cache, "go-build");
  if (await lstat(goBuild).catch(absent())) {
    const size = await ctx.measure(goBuild);
    const c = candidate({
      class: "toolchain",
      scope: "home-cache",
      path: goBuild,
      name: "go-build",
      kind: "dir",
      bytes: size?.bytes ?? null,
      newest: size?.newest ?? null,
    });
    out.push(
      ctx.limits.clearToolchains && (c.bytes ?? 0) > 256 * MiB && !holding(ctx, goBuild).length
        ? { ...c, action: "clear-go", due: true, reason: "空间紧张；Go 构建缓存可随时重建" }
        : { ...c, action: "keep", reason: "空间紧张（橙）时清理" },
    );
  }
  for (const product of await entries(path.join(cache, "puppeteer"))) {
    if (!product.isDirectory()) continue;
    const productDirectory = path.join(cache, "puppeteer", product.name);
    const versions = (await entries(productDirectory))
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
    for (const version of versions.slice(0, -1)) {
      const file = path.join(productDirectory, version),
        size = await ctx.measure(file);
      const c = candidate({
        class: "toolchain",
        scope: "home-cache",
        path: file,
        name: `${product.name}/${version}`,
        kind: "dir",
        bytes: size?.bytes ?? null,
        newest: size?.newest ?? null,
      });
      out.push(
        holding(ctx, file).length
          ? { ...c, action: "keep", reason: "浏览器正在运行" }
          : { ...c, action: "remove", due: true, reason: `已有更新版本 ${versions.at(-1)}` },
      );
    }
  }
  for (const dirent of await entries(cache)) {
    if (dirent.isDirectory() && /backup/u.test(dirent.name) && DATED.test(dirent.name))
      out.push(
        await decideExperiment(ctx, {
          scope: "home-cache",
          path: path.join(cache, dirent.name),
          name: dirent.name,
          kind: "dir",
          dataName: dirent.name,
          category: "backups",
        }),
      );
  }
  return out;
}

export function consolidationCategory(name) {
  if (/^(?:resource-.*(?:test|state|check|verify)|docs-.*test|docs-resource-dev|.*-tests?-)/u.test(name))
    return "tests";
  if (/\.log(?:\.start)?$|^fastpath-state$|report/u.test(name)) return "reports";
  if (/^(?:docs-demand-|chapter\d+-native-|document-key-repro-|docs-index-)/u.test(name)) return "worktrees";
  return "experiments";
}

/** Scattered top-level entries in the user's data-disk directories. */
export async function scanDataScopes(ctx) {
  const out = [];
  for (const scope of ctx.config.dataScopes) {
    if (!ctx.healthy(scope) || !(await lstat(scope).catch(absent()))) continue;
    for (const dirent of await entries(scope)) {
      if (DATA_KEEP.test(dirent.name)) continue;
      const file = path.join(scope, dirent.name),
        kind = kindOf(dirent);
      if (kind === "special" || kind === "link") continue;
      // Inner writes do not touch a directory's own mtime; the measured newest write decides.
      const size = await ctx.measure(file);
      const c = candidate({
        class: "data-scatter",
        scope: "data",
        path: file,
        name: dirent.name,
        kind,
        intent: "consolidate",
        category: consolidationCategory(dirent.name),
        dataName: dirent.name,
        newest: size?.newest ?? null,
        bytes: size?.bytes ?? null,
      });
      const held = holding(ctx, file);
      if (held.length) out.push({ ...c, action: "keep", evidence: held, reason: held.join("，") });
      else if (c.newest == null) out.push({ ...c, action: "keep", reason: "大小测量中" });
      else if (ctx.now - c.newest < DAY) out.push({ ...c, action: "keep", reason: "24 小时内有改动" });
      else if (await ctx.references(dirent.name, ctx.limits.referenceWindow))
        out.push({ ...c, action: "keep", reason: "近期会话提到" });
      else if (!ctx.dataRoot) out.push({ ...c, action: "report", reason: "数据盘不可用" });
      else out.push({ ...c, action: "consolidate", due: true, reason: `归入 docs-space/${c.category}` });
    }
  }
  return out;
}

/** Long-lived processes docs work leaves behind. */
export function scanProcessCandidates(ctx) {
  const out = [],
    t = ctx.limits,
    byPid = new Map(ctx.processes.map((p) => [p.pid, p]));
  const leasesByProcess = new Map();
  for (const lease of ctx.leases) {
    const key = `${lease.pid}:${lease.start}`,
      previous = leasesByProcess.get(key);
    if (!previous || lease.createdAt > previous.createdAt) leasesByProcess.set(key, lease);
  }
  const leaseFor = (p) => leasesByProcess.get(`${p.pid}:${p.start}`);
  const id = (p) => `pid:${p.pid}:${p.start}`;
  const previews = new Set();
  for (const p of ctx.processes) {
    if (p.pid === process.pid) continue;
    const served = previewDirectory(p) ?? (p.env?.DOCS_SPACE_LEASE === "preview" ? leaseFor(p)?.path : null);
    if (served) {
      previews.add(p.pid);
      const lease = leaseFor(p),
        c = candidate({
          class: "preview",
          scope: "process",
          path: id(p),
          name: served,
          kind: "process",
          pid: p.pid,
          start: p.start,
          members: [p, ...descendants(ctx.processes, p.pid)],
          newest: p.startedAt,
          intent: "stop",
          restart: { argv: p.argv, cwd: p.cwd, directory: served, port: p.listen[0]?.port ?? null },
        });
      const exposedTo = p.listen.filter((l) => exposed(l.address));
      if (exposedTo.length)
        c.evidence.push(`监听 ${exposedTo[0].address}:${exposedTo[0].port}，对局域网可见`);
      if (lease?.active)
        out.push({
          ...c,
          action: "keep",
          reason:
            lease.lifecycle === "idle"
              ? "预览自行管理闲置退出；make preview ACTION=status 查看活动"
              : lease.expiresAt
                ? `租约到 ${new Date(lease.expiresAt).toISOString().slice(0, 16)}`
                : "租约",
        });
      else if (lease) out.push({ ...c, action: "stop", due: true, reason: "租约已到期" });
      else if (p.age > t.previewTtl)
        out.push({
          ...c,
          action: "report",
          reason: `未登记租约，已运行 ${formatAge(p.age)}；启动时间不能证明预览已闲置，保留到显式停止或登记租约`,
        });
      else
        out.push({
          ...c,
          action: "keep",
          reason: `运行 ${formatAge(p.age)}；未登记租约，不按启动时间自动停止`,
        });
      continue;
    }
    const placeholder = placeholderKind(p);
    if (placeholder) {
      const c = candidate({
        class: "placeholder",
        scope: "process",
        path: id(p),
        name: p.argv.join(" ").slice(0, 120),
        kind: "process",
        pid: p.pid,
        start: p.start,
        members: [p],
        newest: p.startedAt,
        intent: "stop",
      });
      out.push(
        leaseFor(p)?.active
          ? { ...c, action: "keep", reason: "租约" }
          : p.age > t.placeholderTtl
            ? { ...c, action: "stop", due: true, reason: `空转 ${formatAge(p.age)}` }
            : {
                ...c,
                action: "keep",
                reason: `空转 ${formatAge(p.age)}；超过 ${formatAge(t.placeholderTtl)} 停止`,
              },
      );
    }
  }
  for (const tree of browserTrees(ctx.processes)) {
    const parent = byPid.get(tree.root.ppid);
    const orphan = tree.orphan || parent?.comm === "systemd";
    if (!tree.headless || !orphan) continue;
    const c = candidate({
      class: "browser",
      scope: "process",
      path: id(tree.root),
      name: tree.profile ?? tree.root.argv[0],
      kind: "process",
      pid: tree.root.pid,
      start: tree.root.start,
      members: tree.members,
      bytes: null,
      rss: tree.rss,
      newest: tree.root.startedAt,
      profile: tree.profile,
    });
    out.push(
      tree.root.age > t.browserOrphan
        ? {
            ...c,
            action: "stop",
            due: true,
            reason: `启动者已退出，残留 ${formatAge(tree.root.age)}，${tree.members.length} 个进程`,
          }
        : { ...c, action: "keep", reason: "刚失去启动者，观察中" },
    );
  }
  for (const p of ctx.processes) {
    if (previews.has(p.pid)) continue;
    const open = p.listen.filter((l) => exposed(l.address));
    if (!open.length || !p.paths.some((file) => beneathPath(ctx.repo, file) || /docs/u.test(file))) continue;
    out.push(
      candidate({
        class: "exposed",
        action: "report",
        scope: "process",
        path: id(p),
        name: p.argv.join(" ").slice(0, 120),
        kind: "process",
        pid: p.pid,
        reason: `docs 相关进程监听 ${open[0].address}:${open[0].port}，局域网可直接访问；本地调试请绑定 127.0.0.1`,
      }),
    );
  }
  return out;
}

/** `dist` is the primary output; it is only pointed out when space is critical. */
export async function scanDist(ctx) {
  if (ctx.rank < 3) return [];
  const dist = path.join(ctx.repo, "dist");
  if (!(await lstat(dist).catch(absent()))) return [];
  const size = await ctx.measure(dist);
  return [
    candidate({
      class: "dist",
      action: "report",
      scope: "repo",
      path: dist,
      name: "dist",
      kind: "dir",
      bytes: size?.bytes ?? null,
      newest: size?.newest ?? null,
      reason: "主盘红线，可用 make space ACTION=clean SCOPE=all 清理产物后重新构建",
    }),
  ];
}

/**
 * Temporary-name prefixes the repository itself creates, harvested from its
 * mkdtemp/tempfile calls and cached per commit, plus a few dynamic names.
 */
export async function temporaryPrefixes(repo, cacheFile, uid = process.getuid()) {
  const head = (await run("git", ["-C", repo, "rev-parse", "HEAD"], { timeout: 5e3 })).stdout.trim();
  const cached = await readFile(cacheFile, "utf8")
    .then(JSON.parse)
    .catch(() => null);
  let harvested = cached?.head === head ? cached.prefixes : null;
  if (!harvested) {
    const pattern =
      "(tmpdir\\(\\)|gettempdir\\(\\))[[:space:]]*,[[:space:]]*[\"'`][A-Za-z0-9._-]{3,}|prefix[[:space:]]*=[[:space:]]*[\"'][A-Za-z0-9._-]{3,}";
    const result = await run(
      "git",
      ["-C", repo, "grep", "-h", "-o", "-E", pattern, "--", "srcs", ":!srcs/node_modules"],
      { timeout: 30e3 },
    );
    harvested = [
      ...new Set(
        result.stdout
          .split("\n")
          .map((line) => /["'`]([A-Za-z0-9._-]+)$/u.exec(line)?.[1])
          .filter((prefix) => prefix && prefix.length >= 5 && !PROTECTED_TMP.test(prefix)),
      ),
    ].sort();
    if (result.code === 0) await writeJson(cacheFile, { head, prefixes: harvested }).catch(() => {});
  }
  return [...new Set([...harvested, ...BUILTIN_TMP, `airi-compiler-${uid}-`])];
}
