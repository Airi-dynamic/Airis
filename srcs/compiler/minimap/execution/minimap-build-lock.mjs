import { setTimeout as delay } from "node:timers/promises";
import { acquireBuildLock } from "../../../platform/build-lock.mjs";

/** A just-completed build can hand its lock to queued maintenance before
 * minimap starts. Wait for that owner; never remove or cancel its lease. */
export async function acquireMinimapBuildLock(file, { signal, waitMs = 300000, log = () => {} } = {}) {
  if (!Number.isFinite(waitMs) || waitMs < 0) throw Error("Invalid minimap lock wait");
  const deadline = performance.now() + waitMs;
  let lastLog = -Infinity;
  for (;;) {
    signal?.throwIfAborted();
    try {
      const release = await acquireBuildLock(file);
      if (signal?.aborted) {
        await release();
        signal.throwIfAborted();
      }
      return release;
    } catch (error) {
      const now = performance.now();
      if (error.code !== "BUILD_LOCK_HELD" || now >= deadline) throw error;
      if (now - lastLog >= 30000) {
        log({ phase: "waiting-build-lock", owner: error.owner, lockPath: file });
        lastLog = now;
      }
      await delay(Math.min(250, deadline - now), undefined, { signal });
    }
  }
}
