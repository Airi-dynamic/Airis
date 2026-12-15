/**
 * 清单的**产生**侧：从 git 仓库读端点字节、算逐行摘要、冻结成 airi-review 清单。
 *
 * 与 manifest.mjs 分开的理由只有一个，但是硬性的：这里用 git（execFileSync）与
 * 时钟（createdAt）。渲染路径在 Astro 里要解析清单（remark-review-diff →
 * review/source → manifest.mjs），而 Astro 快路径的前提是「渲染输入未变，产物就
 * 未变」—— 只要渲染路径的 import 闭包够得着这个模块，那条前提就只能靠「没人恰好
 * 调用 prepareManifest」成立。调用方只有 CLI 的评审阶段（review/commands.mjs）。
 *
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { TextDecoder } from "node:util";
import {
  digest,
  safePath,
  textLines,
  changedLines,
  lineDigest,
  isTestPath,
  requiresNote,
} from "./manifest.mjs";

export const git = (repo, args) =>
  execFileSync("git", ["-C", repo, ...args], {
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
function side(bytes, mode, oid = null) {
  if (!bytes) return null;
  let text = null;
  try {
    if (!bytes.includes(0)) text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {}
  const crlf = text?.match(/\r\n/g)?.length ?? 0,
    lf = (text?.match(/\n/g)?.length ?? 0) - crlf;
  return {
    hash: digest(bytes),
    oid,
    mode,
    bytes: bytes.toString("base64"),
    text,
    lines: text === null ? 0 : textLines(text).length,
    eol:
      text === null
        ? null
        : {
            style: crlf && lf ? "mixed" : crlf ? "crlf" : lf ? "lf" : "none",
            finalNewline: text.endsWith("\n"),
          },
  };
}
/** 清单里只留判定要用的端点元数据；字节与文本不外送。 */
const endpoint = (s) => (s ? { hash: s.hash, oid: s.oid, mode: s.mode, lines: s.lines, eol: s.eol } : null);
function glob(pattern, value) {
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\0")
    .replace(/\*/g, "[^/]*")
    .replace(/\0/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${source}$`).test(value);
}
function readSide(repo, rev, name) {
  if (!name || rev === "EMPTY") return null;
  const entry = git(repo, ["ls-tree", "-z", rev, "--", name]).toString().split("\0")[0];
  if (!entry) return null;
  const [mode, , oid] = entry.split(/\s+/);
  return side(mode === "160000" ? Buffer.from(oid + "\n") : git(repo, ["cat-file", "blob", oid]), mode, oid);
}
export function prepareManifest({
  repo,
  commit,
  branch,
  base = "HEAD",
  before,
  after,
  worktree = false,
  staged = false,
  paths = [],
  context = [],
  includeTests = false,
  includeUntracked = false,
  testRules = [],
}) {
  if (!!before !== !!after) throw new Error("直接比较必须同时提供 before 和 after");
  if (
    !Array.isArray(testRules) ||
    testRules.some((r) => typeof r.pattern !== "string" || typeof r.test !== "boolean")
  )
    throw new Error("测试规则必须是 {pattern,test} 数组");
  repo = fs.realpathSync(repo);
  const indexVersion = worktree || staged ? digest(git(repo, ["ls-files", "--stage", "-z"])) : null;
  const workingSet = worktree ? digest(git(repo, ["status", "--porcelain=v1", "-z", "--", ...paths])) : null;
  const resolve = (ref) =>
    git(repo, ["rev-parse", "--verify", `${ref}^{commit}`])
      .toString()
      .trim();
  let old, next;
  if (commit) {
    next = resolve(commit);
    old = git(repo, ["rev-list", "--parents", "-n", "1", next]).toString().trim().split(" ")[1] ?? "EMPTY";
  } else if (branch) {
    next = resolve(branch);
    old = git(repo, ["merge-base", resolve(base), next])
      .toString()
      .trim();
  } else {
    old = resolve(before ?? base);
    next = worktree ? "WORKTREE" : staged ? "INDEX" : resolve(after ?? "HEAD");
  }
  const args =
    old === "EMPTY"
      ? ["diff-tree", "--root", "--no-commit-id", "-r", "--name-status", "-z", next]
      : ["diff", "--no-ext-diff", "--no-textconv", "--name-status", "-z", "--find-renames", old];
  if (old !== "EMPTY") {
    if (staged) args.push("--cached");
    else if (!worktree) args.push(next);
  }
  args.push("--", ...paths);
  const tokens = git(repo, args).toString().split("\0");
  const changes = [];
  for (let i = 0; tokens[i];) {
    const status = tokens[i++],
      a = tokens[i++],
      b = /^[RC]/.test(status) ? tokens[i++] : a;
    changes.push({ status, oldPath: status === "A" ? null : a, newPath: status === "D" ? null : b });
  }
  if (worktree && includeUntracked)
    for (const p of git(repo, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...paths])
      .toString()
      .split("\0")
      .filter(Boolean))
      changes.push({ status: "A", oldPath: null, newPath: p });
  const indexSide = (p) => {
    safePath(p);
    const record = git(repo, ["ls-files", "--stage", "-z", "--", p]).toString().split("\0")[0];
    if (!record) return null;
    const [mode, oid, stage] = record.split(/\s+/);
    if (stage !== "0") throw new Error(`未解决的冲突: ${p}`);
    return side(
      mode === "160000" ? Buffer.from(oid + "\n") : git(repo, ["cat-file", "blob", oid]),
      mode,
      oid,
    );
  };
  const currentSide = (p) => {
    if (!p) return null;
    safePath(p);
    if (!worktree) {
      if (!staged) return readSide(repo, next, p);
      return indexSide(p);
    }
    const full = path.join(repo, p);
    let stat;
    try {
      stat = fs.lstatSync(full);
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw e;
    }
    if (stat.isSymbolicLink()) return side(Buffer.from(fs.readlinkSync(full)), "120000");
    if (stat.isDirectory()) return side(Buffer.from(git(full, ["rev-parse", "HEAD"]).toString()), "160000");
    const real = fs.realpathSync(full);
    if (!real.startsWith(repo + path.sep)) throw new Error(`路径越出仓库: ${p}`);
    return side(fs.readFileSync(full), stat.mode & 0o111 ? "100755" : "100644");
  };
  const files = changes.map(({ status, oldPath, newPath }) => {
    if (oldPath) safePath(oldPath);
    if (newPath) safePath(newPath);
    const a = readSide(repo, old, oldPath),
      b = currentSide(newPath);
    const classify = (p) => testRules.reduce((v, r) => (glob(r.pattern, p) ? r.test : v), isTestPath(p));
    // A production endpoint keeps a move across the test boundary in scope.
    const test = [oldPath, newPath].filter(Boolean).every(classify);
    const events = [];
    if (!a) events.push("added");
    if (!b) events.push("deleted");
    if (oldPath && newPath && oldPath !== newPath) events.push("renamed");
    if (a && b && a.mode !== b.mode) events.push("mode");
    if ([a, b].some((s) => s && (s.text === null || s.mode === "120000" || s.mode === "160000")))
      events.push("nontext");
    if (
      a?.text != null &&
      b?.text != null &&
      (a.eol.style !== b.eol.style || a.eol.finalNewline !== b.eol.finalNewline)
    )
      events.push("eol");
    const required = events.includes("nontext")
      ? { before: [], after: [] }
      : changedLines(a?.text ?? "", b?.text ?? "");
    // 摘要与 required 一一对应：第 i 行是否被抄错，靠第 i 条摘要判定。
    const vector = (s, nums) => {
      const lines = s?.text == null ? [] : textLines(s.text);
      return nums.map((n) => lineDigest(lines[n - 1] ?? ""));
    };
    return {
      id: digest(`${oldPath}\0${newPath}`).slice(0, 16),
      status,
      oldPath,
      newPath,
      test,
      explain: includeTests || !test,
      events,
      required,
      requiredNotes: {
        before: required.before.filter((n) =>
          requiresNote(oldPath ?? newPath, textLines(a?.text ?? "")[n - 1] ?? ""),
        ),
        after: required.after.filter((n) =>
          requiresNote(newPath ?? oldPath, textLines(b?.text ?? "")[n - 1] ?? ""),
        ),
      },
      before: endpoint(a),
      after: endpoint(b),
      digests: { before: vector(a, required.before), after: vector(b, required.after) },
    };
  });
  const sources = { before: Object.create(null), after: Object.create(null) };
  for (const file of files) {
    if (file.before) sources.before[file.oldPath] = file.before;
    if (file.after) sources.after[file.newPath] = file.after;
  }
  const frozen = [];
  for (const p of context) {
    safePath(p);
    const a = readSide(repo, old, p),
      b = currentSide(p);
    if (!a && !b) throw new Error(`上下文文件在两端均不存在: ${p}`);
    if (a) sources.before[p] = endpoint(a);
    if (b) sources.after[p] = endpoint(b);
    // 上下文文件全程可被引用，因此需要整份逐行摘要。
    const vector = (s) =>
      s?.text == null ? null : { lines: s.lines, digests: textLines(s.text).map(lineDigest) };
    frozen.push({ path: p, before: vector(a), after: vector(b) });
  }
  if (indexVersion && indexVersion !== digest(git(repo, ["ls-files", "--stage", "-z"])))
    throw new Error("准备期间暂存区发生变化，请重新 prepare");
  if (worktree) {
    if (workingSet !== digest(git(repo, ["status", "--porcelain=v1", "-z", "--", ...paths])))
      throw new Error("准备期间工作树文件列表发生变化，请重新 prepare");
    for (const [p, s] of Object.entries(sources.after))
      if (s && currentSide(p)?.hash !== s.hash) throw new Error(`准备期间文件变化: ${p}，请重新 prepare`);
  }
  const data = {
    version: 2,
    repo,
    before: old,
    after: next,
    createdAt: new Date().toISOString(),
    scope: {
      paths,
      includeTests,
      includeUntracked,
      testRules,
      context,
      mode: worktree ? "worktree" : staged ? "staged" : branch ? "branch" : commit ? "commit" : "snapshots",
    },
    files,
    context: frozen,
  };
  return { ...data, id: digest(JSON.stringify(data)) };
}
