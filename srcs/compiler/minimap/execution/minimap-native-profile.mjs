/** Private native-browser storage, admitted on its filesystem and charged to
 * the browser's existing resident-memory owner when backed by tmpfs. */
import path from "node:path";
import os from "node:os";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, statfs } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { reserveDisk, processIdentity } from "../../storage/cache/disk-lifecycle.mjs";

const TMPFS_MAGIC = 0x01021994;
const absent = (error) => {
  if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error;
  return null;
};

async function allocatedBytes(root) {
  const pending = [root],
    seen = new Set();
  let bytes = 0;
  while (pending.length) {
    const file = pending.pop(),
      info = await lstat(file).catch(absent);
    if (!info) continue;
    const key = `${info.dev}:${info.ino}`;
    if (seen.has(key)) continue;
    seen.add(key);
    bytes += info.blocks * 512;
    if (info.isDirectory()) {
      const names = await readdir(file).catch(absent);
      if (names) for (const name of names) pending.push(path.join(file, name));
    }
  }
  return bytes;
}

/** Puppeteer rejects a failed launch before its asynchronous close finishes.
 * On Linux the unique, private user-data-dir argument proves which process
 * group belongs to this launch; do not delete its files while it can write. */
async function retireFailedLaunch(userDataDir) {
  for (;;) {
    let found = false;
    for (const name of await readdir("/proc")) {
      if (!/^\d+$/u.test(name)) continue;
      const pid = Number(name),
        owner = await processIdentity(pid).catch((error) => {
          if (["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(error.code)) return null;
          throw error;
        });
      if (!owner) continue;
      const command = await readFile(`/proc/${name}/cmdline`).catch((error) => {
        if (["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(error.code)) return null;
        throw error;
      });
      if (!command) continue;
      const args = command.toString().split("\0");
      if (!args.includes(`--user-data-dir=${userDataDir}`)) continue;
      found = true;
      try {
        // Chrome is launched detached by Puppeteer. Kill the group only when
        // this owned process is its leader; otherwise retire this member.
        const stat = await readFile(`/proc/${name}/stat`, "utf8"),
          fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        if (fields[19] !== owner.start) continue;
        // Neither a reused PID nor an exec into another program inherits this
        // profile's authority. Recheck both witnesses immediately before kill.
        const currentCommand = await readFile(`/proc/${name}/cmdline`),
          current = await processIdentity(pid);
        if (
          current?.start !== owner.start ||
          !currentCommand.toString().split("\0").includes(`--user-data-dir=${userDataDir}`)
        )
          continue;
        process.kill(Number(fields[2]) === pid ? -pid : pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error;
      }
    }
    if (!found) return;
    await delay(20);
  }
}

export async function createMinimapNativeProfile({ sourceBytes, signal }) {
  // Keep Puppeteer's own platform-specific temporary profile lifecycle on
  // other hosts. Linux permits both filesystem and process-exit proofs here.
  if (process.platform !== "linux") return null;
  signal.throwIfAborted();
  let root, release;
  try {
    const base = "/dev/shm",
      space = await statfs(base);
    if (space.type === TMPFS_MAGIC) {
      const parent = path.join(base, `airi-docs-native-${process.getuid()}`);
      await mkdir(parent, { recursive: true, mode: 0o700 });
      const info = await lstat(parent);
      if (
        !info.isDirectory() ||
        info.uid !== process.getuid() ||
        info.mode & 0o077 ||
        (await realpath(parent)) !== parent
      )
        throw Error("unowned native profile directory");
      root = await mkdtemp(path.join(parent, "browser-"));
      // This is a growth estimate, not a profile/document size limit. Use the
      // existing cold browser allowance, and serialize admission with other
      // workspaces through the existing volume reservation protocol. No CAS
      // root is supplied, so this optional optimization cannot trigger GC.
      release = await reserveDisk(root, {
        estimatedBytes: 2 * 2 ** 30 + 64 * sourceBytes,
        minimumFreeBytes: Math.ceil(space.blocks * space.bsize * 0.1),
        pressureFreeBytes: Math.ceil(space.blocks * space.bsize * 0.1),
        purpose: "native-browser-profile",
      });
    }
  } catch (error) {
    if (root) await rm(root, { recursive: true, force: true });
    root = undefined;
    if (!["ENOENT", "EACCES", "EPERM", "EROFS", "ENOSPC", "DISK_PRESSURE"].includes(error.code)) throw error;
  }
  if (!root) {
    // An inherited TMPDIR may itself be the rejected tmpfs. Do not silently
    // re-enter that volume without admission through the fallback path.
    let base = os.tmpdir();
    if ((await statfs(base)).type === TMPFS_MAGIC) {
      base = path.join(os.homedir(), ".cache", "airi-docs-native");
      await mkdir(base, { recursive: true, mode: 0o700 });
      if ((await statfs(base)).type === TMPFS_MAGIC)
        throw Error("No disk-backed fallback for native browser profile");
    }
    root = await mkdtemp(path.join(base, "airi-native-browser-"));
  }
  const userDataDir = path.join(root, "profile"),
    temporary = path.join(root, "tmp");
  let closing;
  const cleanup = () =>
    (closing ??= (async () => {
      await rm(root, { recursive: true, force: true });
      await release?.();
    })());
  try {
    const memory = (await statfs(root)).type === TMPFS_MAGIC;
    signal.throwIfAborted();
    await mkdir(temporary);
    return {
      userDataDir,
      env: { ...process.env, TMPDIR: temporary },
      storage: memory ? "tmpfs" : "disk",
      async residentBytes() {
        if (!memory) return 0;
        const bytes = await allocatedBytes(root);
        await release?.check();
        return bytes;
      },
      cleanup,
      async launchFailed() {
        await retireFailedLaunch(userDataDir);
        await cleanup();
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
