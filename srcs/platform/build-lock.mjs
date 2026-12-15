/** Exclusive ownership of a build or validation workspace. */
import { mkdir, readFile, writeFile, link, unlink, rmdir } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";

// Keep every address an older process could actually have acquired. Nested
// outputs can exceed NAME_MAX even on Linux after base64 expansion. Their
// digest also identifies the compiler namespace during cache eviction.
export function commandOutputLockName(output) {
  const name = "command-output-" + Buffer.from(output).toString("base64url") + ".lock";
  return name.length <= 255
    ? name
    : "command-output-sha256-" + createHash("sha256").update(output).digest("hex") + ".lock";
}

export function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export async function acquireBuildLock(lockPath, { isProcessAlive = processIsAlive } = {}) {
  await mkdir(path.dirname(lockPath), { recursive: true });
  const owner = { pid: process.pid, startedAt: new Date().toISOString(), nonce: randomUUID() };
  // The public lease keeps its exact identity (including legacy/custom output
  // names). Its private atomic-publication inode need not repeat that long
  // basename before adding the nonce; maintenance still recognizes .owner-.
  const privateName = createHash("sha256").update(path.resolve(lockPath)).digest("hex"),
    privateFile = path.join(path.dirname(lockPath), `${privateName}.owner-${owner.nonce}.tmp`),
    reclaim =
      Buffer.byteLength(path.basename(lockPath) + ".reclaim") <= 255
        ? `${lockPath}.reclaim`
        : path.join(path.dirname(lockPath), privateName + ".lock.reclaim");
  const readOwner = async () => {
    let text;
    try {
      text = await readFile(lockPath, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return undefined;
      throw error;
    }
    try {
      const value = JSON.parse(text);
      return Number.isInteger(value?.pid) && value.pid > 0 ? value : null;
    } catch {
      return null;
    }
  };
  const assertInactive = (value) => {
    if (value && isProcessAlive(value.pid))
      throw Object.assign(
        Error(
          `another documentation build is active (pid ${value.pid}, since ${value.startedAt ?? "unknown"})`,
        ),
        { code: "BUILD_LOCK_HELD", owner: value, lockPath },
      );
  };
  const cleanupReclaim = async () => {
    try {
      try {
        await unlink(path.join(reclaim, "owner.json"));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      await rmdir(reclaim);
    } catch (error) {
      // Preserve the primary failure or already granted lease. The remaining
      // marker is evidence for maintenance, never permission to guess an owner.
      console.warn(`[lock] stale-owner recovery cleanup pending: ${reclaim}: ${error.message}`);
    }
  };
  const lease = () => {
    let released = false;
    return async () => {
      if (released) return;
      const current = await readOwner();
      if (current !== undefined && current?.nonce !== owner.nonce)
        throw Error("documentation build lock ownership conflict during release");
      try {
        await unlink(lockPath);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      released = true;
    };
  };
  try {
    // Publish complete ownership atomically; readers can never see our empty
    // record. Linking is exclusive, and does not replace an existing owner.
    await writeFile(privateFile, JSON.stringify(owner) + "\n", { flag: "wx", mode: 0o600 });
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        await link(privateFile, lockPath);
        return lease();
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      const current = await readOwner();
      assertInactive(current);
      if (current === undefined) continue;
      if (current === null) {
        if (attempt === 7) throw Error(`unverified documentation build lock owner: ${lockPath}`);
        // Allow a legacy writer's short publication gap; age is not proof
        // that an unknown owner is dead, so never remove a malformed record.
        await delay(10);
        continue;
      }
      try {
        await mkdir(reclaim);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        await delay(10);
        continue;
      }
      try {
        await writeFile(path.join(reclaim, "owner.json"), JSON.stringify(owner), { flag: "wx", mode: 0o600 });
        // Serialize stale removal and recheck inside the claim. A contender
        // cannot delete a replacement that appeared after its first read.
        const latest = await readOwner();
        assertInactive(latest);
        if (latest === null) continue;
        if (latest !== undefined) await unlink(lockPath);
        try {
          await link(privateFile, lockPath);
          return lease();
        } catch (error) {
          if (error.code !== "EEXIST") throw error;
        }
      } finally {
        await cleanupReclaim();
      }
    }
    throw Error(`failed to acquire documentation build lock; reclamation may be active: ${lockPath}`);
  } finally {
    try {
      await unlink(privateFile);
    } catch (error) {
      if (error.code !== "ENOENT")
        console.warn(`[lock] private ownership record cleanup pending: ${privateFile}: ${error.message}`);
    }
  }
}
