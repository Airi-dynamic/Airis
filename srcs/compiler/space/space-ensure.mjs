/**
 * Start the space sentinel when docs work happens. Kept free of heavy imports
 * so builds and maintenance can call it on every run at negligible cost.
 */
import path from "node:path";
import os from "node:os";
import { spawn, execFileSync } from "node:child_process";
import {
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  writeFileSync,
  lstatSync,
  realpathSync,
} from "node:fs";
import { hostResourceDirectory, hostMaintenanceTool } from "../execution/resources/host-resource-state.mjs";

/** Native launchers can replace argv with "airi-docs". Authenticate the
 * private sentinel registration against its lock and Linux creation tick. */
export function sentinelOwner(space) {
  try {
    const readRecord = (file) => {
      if (!lstatSync(file).isFile() || realpathSync(file) !== file) throw Error("redirected sentinel record");
      return JSON.parse(readFileSync(file, "utf8"));
    };
    const pid = Number(readFileSync(path.join(space, "sentinel.pid"), "utf8"));
    if (!Number.isInteger(pid) || pid < 1 || lstatSync(`/proc/${pid}`).uid !== process.getuid()) return null;
    const lock = readRecord(path.join(space, "sentinel.lock"));
    if (lock.pid !== pid || typeof lock.nonce !== "string") return null;
    const text = readFileSync(`/proc/${pid}/stat`, "utf8"),
      start = text.slice(text.lastIndexOf(")") + 2).split(" ")[19];
    let registered;
    try {
      registered = readRecord(path.join(space, "sentinel-owner.json"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (registered) {
      if (
        registered.version !== 1 ||
        registered.owner?.pid !== pid ||
        registered.owner.start !== start ||
        registered.owner.host !== os.hostname() ||
        typeof registered.script !== "string"
      )
        return null;
      return { pid, start, script: registered.script };
    }
    // Older runners registered only a PID and wall-clock lock time. A reused
    // PID born after that lock must never be treated as the old sentinel.
    const boot = Number(/^btime (\d+)$/mu.exec(readFileSync("/proc/stat", "utf8"))?.[1]);
    const ticks = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8", timeout: 1000 }));
    const createdAt = (boot + Number(start) / ticks) * 1000;
    if (
      !Number.isFinite(createdAt) ||
      !Number.isFinite(Date.parse(lock.startedAt)) ||
      createdAt > Date.parse(lock.startedAt) + 1000
    )
      return null;
    return { pid, start, script: null };
  } catch {
    return null;
  }
}
export const sentinelRunning = (space) => Boolean(sentinelOwner(space));

/** Disabled inside tests and when the host opts out; never throws. */
export function ensureSpaceSentinel({ space = path.join(hostResourceDirectory(), "space") } = {}) {
  try {
    if (
      process.env.AIRI_DOCS_SPACE_SENTINEL === "0" ||
      process.env.NODE_TEST_CONTEXT ||
      process.platform !== "linux"
    )
      return false;
    mkdirSync(space, { recursive: true });
    // Docs activity keeps the sentinel's loop alive; its mtime is the signal.
    writeFileSync(path.join(space, "activity"), "");
    if (sentinelRunning(space)) return false;
    const sentinelScript = hostMaintenanceTool("space-sentinel.mjs");
    const log = openSync(path.join(space, "sentinel.log"), "a");
    const child = spawn("nice", ["-n", "15", "ionice", "-c3", process.execPath, sentinelScript, "run"], {
      detached: true,
      stdio: ["ignore", log, log],
      cwd: "/",
    });
    child.on("error", () => {});
    child.unref();
    closeSync(log);
    return true;
  } catch {
    return false;
  }
}
