import { task, progressEnabled } from "../../../platform/task-progress.mjs";
/** Serialize acquisition/GC critical sections across processes as well as
 * within a host. A live maintenance owner is a wait, never a stale-lock claim. */
import { acquireBuildLock } from "../../../platform/build-lock.mjs";
import path from "node:path";
import { requestMaintenanceYield } from "../../storage/cache/storage-lifecycle.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { waitForCommandTurn } from "../command-request-admission.mjs";
const queues = new Map();
export async function acquireCommandInputLock(file, { signal } = {}) {
  signal?.throwIfAborted();
  const contended = queues.has(file),
    prior = queues.get(file) ?? Promise.resolve();
  let done;
  const turn = new Promise((resolve) => {
      done = resolve;
    }),
    next = prior.then(() => turn);
  queues.set(file, next);
  next.then(() => {
    if (queues.get(file) === next) queues.delete(file);
  });
  let waiting, release;
  const observe = () => {
    if (!waiting && progressEnabled()) waiting = task("等待快照临界区", { kind: "wait", object: file });
    waiting?.update({ state: "waiting", waitingReason: "等待前一个输入捕获或回收操作释放锁" });
  };
  try {
    if (contended) observe();
    await waitForCommandTurn(prior, signal);
    for (;;) {
      signal?.throwIfAborted();
      try {
        release = await acquireBuildLock(file);
        break;
      } catch (error) {
        if (error.code !== "BUILD_LOCK_HELD") throw error;
        // Publication waits for the output slot before opening a CAS reader.
        // Signal here too, otherwise the reader cannot ask for the handoff.
        if (/^(?:build|command-output-[\w-]+)\.lock$/u.test(path.basename(file)))
          await requestMaintenanceYield(path.join(path.dirname(file), "compiler/shared"));
        observe();
      }
      await waitForCommandTurn(delay(50), signal);
    }
    signal?.throwIfAborted();
  } catch (error) {
    try {
      await release?.();
    } finally {
      done();
      waiting?.end();
    }
    throw error;
  }
  waiting?.end();
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      await release();
    } finally {
      done();
    }
  };
}
