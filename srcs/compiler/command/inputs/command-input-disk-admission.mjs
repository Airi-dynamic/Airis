/** Snapshot copies are writes too: admit them before creating copied bytes.
 * Verified resident no-ops never enter this phase or scan cache libraries. */
import path from "node:path";
import { mkdir, stat } from "node:fs/promises";
import { reserveDisk, createWriteGuard } from "../../storage/cache/disk-lifecycle.mjs";
import { finishWithCleanup } from "../../execution/diagnostics.mjs";

export async function withCommandInputDiskAdmission(
  { origin, storage, cacheRelative, disk, lazy = false },
  capture,
  { reserve = reserveDisk, inspect = stat } = {},
) {
  const cache = path.join(origin, cacheRelative);
  await mkdir(cache, { recursive: true });
  await mkdir(storage, { recursive: true });
  let release, guard, pending;
  const initialize = () =>
    (pending ??= (async () => {
      const [cacheStat, inputStat] = await Promise.all([inspect(cache), inspect(storage)]);
      // Normal builds and native collectors share the same reservation ledger.
      // A separately mounted cache must not admit input copies on the wrong disk.
      const ledger = cacheStat.dev === inputStat.dev ? cache : storage;
      release = await reserve(ledger, { ...disk, root: origin, purpose: "command-input" });
      guard = createWriteGuard(release.check);
      return guard;
    })());
  if (!lazy) await initialize();
  const admitWrite = async (bytes) => (await initialize())(bytes);
  let failure;
  try {
    return await capture(admitWrite);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (release)
      await finishWithCleanup(failure, [
        () =>
          release
            .observe(guard.statistics().allocatedAdmissionBytes)
            .catch((error) => console.warn("[disk] input allocation observation skipped: " + error.message)),
        release,
      ]);
  }
}
