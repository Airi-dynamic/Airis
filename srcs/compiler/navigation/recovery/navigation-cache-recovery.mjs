import path from "node:path";
import { lstat, mkdir, readFile, rename, rmdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { acquireMaintenance } from "../../storage/cache/storage-lifecycle.mjs";
import { acquireCommandInputLock } from "../../command/inputs/command-acquisition-lock.mjs";

/** Preserve the failed cache for inspection. Frozen source, raw LSP
 * checkpoints and author inputs are outside this derived proof store. */
export async function recoverFailedNavigationCache(cache, { signal } = {}) {
  const directory = path.join(cache, "navigation-owned-v1");
  const marker = path.join(directory, "integrity-state.json");
  const failed = async () => {
    const info = await lstat(marker).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!info) return false;
    if (!info.isFile()) throw Error("redirected navigation integrity marker");
    const bytes = await readFile(marker, "utf8").catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (bytes === null) return false;
    const state = JSON.parse(bytes);
    return state.schema === "OwnedNavigationIntegrity/1" && state.status === "failed";
  };
  if (!(await failed())) return false;
  const releaseRecovery = await acquireCommandInputLock(directory + ".recovery.lock", { signal });
  try {
    // A concurrent command can finish the same repair before this one enters.
    if (!(await failed())) return true;
    const release = await acquireMaintenance(directory);
    try {
      const previous = path.join(cache, "failed-navigation-" + randomUUID());
      await mkdir(previous, { mode: 0o700 });
      const moved = [];
      try {
        // The marker is moved last. An interrupted reset remains fail-closed.
        for (const name of [
          "proofs.sqlite",
          "proofs.sqlite-wal",
          "proofs.sqlite-shm",
          "nodes",
          "objects",
          "integrity-state.json",
        ]) {
          try {
            await rename(path.join(directory, name), path.join(previous, name));
            moved.push(name);
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
        }
      } catch (error) {
        for (const name of moved.reverse())
          await rename(path.join(previous, name), path.join(directory, name));
        await rmdir(previous);
        throw error;
      }
      console.warn("[symbols:recovery] retained failed proof cache at " + previous);
      return true;
    } finally {
      await release();
    }
  } finally {
    await releaseRecovery();
  }
}
