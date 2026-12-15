/** Small primitives shared by the space governance modules. */
import path from "node:path";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, lstat, mkdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";

export const MiB = 2 ** 20,
  GiB = 2 ** 30,
  MINUTE = 60e3,
  HOUR = 3600e3,
  DAY = 24 * HOUR;
export const NOTE = "MOVED-TO-DATA-DISK.md";

export const absent =
  (fallback = null) =>
  (error) => {
    if (error?.code === "ENOENT") return fallback;
    throw error;
  };

export const sha = (text) => createHash("sha256").update(text).digest("hex");

/** Kernel start time of a pid, or null; together with the pid it is an identity. */
export async function processStart(pid, proc = "/proc") {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const stat = await readFile(path.join(proc, String(pid), "stat"), "utf8").catch(() => null);
  return stat ? stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] : null;
}

/**
 * Remove a tree completely. Read-only snapshots are made writable first; a
 * tree that still exists afterwards is an error, never a silent success.
 */
export async function removeTree(target) {
  try {
    await rm(target, { recursive: true, force: true, maxRetries: 2 });
  } catch (error) {
    if (!["EACCES", "EPERM", "ENOTEMPTY"].includes(error.code)) throw error;
    await run("chmod", ["-R", "u+rwX", target], { timeout: 1800e3 });
    await rm(target, { recursive: true, force: true, maxRetries: 2 });
  }
  if (await lstat(target).catch(absent())) throw Error(`删除未完成：${target}`);
}

/**
 * Relative listing used to prove a copy: type, size and whole-second mtime of
 * regular files; type and length of links; type only for directories.
 */
export async function listTree(root, { timeout = 1800e3 } = {}) {
  const result = await run("find", [root, "-printf", "%y\\t%s\\t%T@\\t%P\\0"], { timeout });
  if (result.code !== 0) throw Error(`列出 ${root} 失败：${result.timedOut ? "超时" : result.stderr.trim()}`);
  const listing = new Map();
  for (const record of result.stdout.split("\0")) {
    if (!record) continue;
    const [type, size, mtime, ...rest] = record.split("\t");
    const relative = rest.join("\t");
    listing.set(
      relative,
      type === "f" ? `f:${size}:${Math.floor(Number(mtime))}` : type === "l" ? `l:${size}` : type,
    );
  }
  return listing;
}

export function compareListings(expected, actual) {
  const differences = [];
  for (const [file, value] of expected) if (actual.get(file) !== value) differences.push(file);
  for (const file of actual.keys()) if (!expected.has(file)) differences.push(file);
  return differences;
}

/**
 * Run a helper with a hard deadline. A child blocked in uninterruptible sleep
 * cannot be killed; the caller is released anyway and the child is detached so
 * a hung volume never pins the governance process itself.
 */
export function run(command, args, { timeout = 60e3, cwd, env, input } = {}) {
  return new Promise((resolve) => {
    // Chunks are decoded together: a multibyte file name split across two
    // chunks would otherwise decode differently from run to run.
    const stdout = [],
      stderr = [];
    let done = false,
      timer;
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: [input == null ? "ignore" : "pipe", "pipe", "pipe"],
    });
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        ...result,
      });
    };
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      finish({ code: null, timedOut: true });
    }, timeout);
    child.stdout.on("data", (data) => stdout.push(data));
    child.stderr.on("data", (data) => stderr.push(data));
    child.on("error", (error) => finish({ code: null, error }));
    child.on("close", (code, signal) => finish({ code, signal }));
    if (input != null) child.stdin.end(input);
  });
}

export async function writeJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value, null, 1) + "\n", { mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await unlink(temporary).catch(absent());
  }
}

/** Append-only ledger with a bounded size; the previous generation is kept. */
export async function appendJsonl(file, value, { cap = 8 * MiB } = {}) {
  await mkdir(path.dirname(file), { recursive: true });
  const info = await stat(file).catch(absent());
  if (info && info.size > cap) await rename(file, file + ".previous");
  await appendFile(file, JSON.stringify(value) + "\n", { mode: 0o600 });
}

export function formatBytes(bytes) {
  if (bytes == null || !Number.isFinite(bytes)) return "?";
  const units = [
    ["T", 2 ** 40],
    ["G", GiB],
    ["M", MiB],
    ["K", 1024],
  ];
  for (const [unit, size] of units)
    if (Math.abs(bytes) >= size) {
      const value = bytes / size;
      return (value >= 100 ? value.toFixed(0) : value.toFixed(1)) + unit;
    }
  return bytes + "B";
}

export function formatAge(ms) {
  if (ms == null || !Number.isFinite(ms)) return "?";
  if (ms < HOUR) return Math.max(0, Math.round(ms / MINUTE)) + " 分钟";
  if (ms < 2 * DAY) return (ms / HOUR).toFixed(ms < 10 * HOUR ? 1 : 0) + " 小时";
  return (ms / DAY).toFixed(1) + " 天";
}

export function parseDuration(text) {
  const match = /^(\d+(?:\.\d+)?)(m|h|d)$/u.exec(String(text).trim());
  if (!match) throw Error(`无法识别的时长 ${text}；用 30m、24h、7d 这样的写法`);
  return Number(match[1]) * { m: MINUTE, h: HOUR, d: DAY }[match[2]];
}

export const beneathPath = (base, file) =>
  base === "/" ? file.startsWith("/") : file === base || file.startsWith(base + path.sep);

export const localTime = (ms) => {
  const date = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};
