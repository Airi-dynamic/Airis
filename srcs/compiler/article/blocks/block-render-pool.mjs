import { currentTaskResources } from "../../execution/resources/task-resources.mjs";
import { Worker } from "node:worker_threads";
import { deserializeError } from "../../execution/diagnostics.mjs";

/** At most one input and output per admitted lane; deterministic delivery.
 * A worker failure stops admission; already-started work drains before close. */
export async function renderBlockRegions(
  tasks,
  { workers = 4, inline = false, signal, onResult, inlineBudget, elasticInline = false, ...shared } = {},
) {
  signal?.throwIfAborted();
  const resources = currentTaskResources();
  // The actual independent region plan is a better parallel-work signal than
  // Markdown bytes. Leave small plans inline; one full granted CPU wave may
  // borrow the existing graph, without starting another pool or page owner.
  if (
    inline &&
    elasticInline &&
    resources &&
    Number.isSafeInteger(inlineBudget?.workers) &&
    inlineBudget.workers > 1 &&
    tasks.length >= inlineBudget.workers
  )
    inline = false;
  if (inline) {
    // The actual bounded plan remains inside this already admitted parent.
    // Future documents may now enter without hiding an undisclosed child wave.
    resources?.frontierReady?.();
    const { executeBlockTask, prepareBlockSemanticPage } = await import("./block-task.mjs");
    const { releaseFreshSemanticBlock } = await import("../../semantic/blocks/semantic-block-ir.mjs");
    const capacity = Math.max(
      1,
      (inlineBudget?.memoryBytes ?? 0) - (shared.retainedBytes ?? inlineBudget?.memoryBytes ?? 0),
    );
    let used = 0;
    const waiting = [];
    const release = () => {
      while (waiting.length && used + waiting[0].bytes <= capacity) {
        const item = waiting.shift();
        used += item.bytes;
        item.ready.resolve(() => {
          used -= item.bytes;
          release();
        });
      }
    };
    const borrow = async (bytes, run) => {
      const ready = Promise.withResolvers();
      waiting.push({ bytes: Math.max(1, Math.min(capacity, bytes)), ready });
      release();
      const finish = await ready.promise;
      try {
        signal?.throwIfAborted();
        return await run();
      } finally {
        finish();
      }
    };
    // A heavy miss owns all optional transient headroom. Hit restoration may
    // overlap only within the parent's existing admitted bytes; no new lease.
    const inlineExecution = { compute: (run) => borrow(capacity, run), restore: borrow };
    const execute = async (task, ordinal) => {
      signal?.throwIfAborted();
      if (task.ordinal !== ordinal) throw Error("inline block task order mismatch");
      let freshBlock;
      try {
        const value = await executeBlockTask(
          { ...shared, ...task, inlineExecution },
          {
            onFreshBlock:
              shared.semanticIR && shared.semanticPage !== false && shared.analysisKey
                ? (token) => {
                    freshBlock = token;
                  }
                : undefined,
          },
        );
        if (value.block && shared.semanticIR && shared.semanticPage !== false && shared.analysisKey) {
          await prepareBlockSemanticPage(value, {
            ordinal,
            inlineExecution,
            freshBlock,
            analysisKey: shared.analysisKey,
            cacheRoot: shared.cacheRoot,
            force: task.force ?? shared.force,
          });
        }
        signal?.throwIfAborted();
        return value;
      } finally {
        releaseFreshSemanticBlock(freshBlock);
      }
    };
    const eligible =
      shared.semanticIR &&
      shared.cacheRoot &&
      /^[a-f0-9]{64}$/u.test(shared.regionKey ?? "") &&
      (shared.semanticPage === false || /^[a-f0-9]{64}$/u.test(shared.analysisKey ?? "")) &&
      tasks.every((task) => task.kind === undefined);
    const limit =
      eligible && Number.isSafeInteger(inlineBudget?.io) && inlineBudget.io > 0 ? inlineBudget.io : 1;
    const results = [],
      pending = new Map();
    let next = 0,
      failed = false;
    const admit = () => {
      while (!failed && next < tasks.length && pending.size < limit) {
        const ordinal = next++;
        pending.set(
          ordinal,
          Promise.resolve()
            .then(() => execute(tasks[ordinal], ordinal))
            .then(
              (value) => ({ ok: true, value }),
              (error) => {
                failed = true;
                return { ok: false, error };
              },
            ),
        );
      }
    };
    try {
      admit();
      for (let ordinal = 0; ordinal < tasks.length; ordinal++) {
        const result = await pending.get(ordinal);
        if (!result.ok) throw result.error;
        signal?.throwIfAborted();
        results.push(result.value);
        onResult?.(result.value);
        pending.delete(ordinal);
        admit();
      }
      return results;
    } finally {
      await Promise.all(pending.values());
    }
  }
  if (resources) {
    const values = await resources.batch(tasks, shared);
    for (const value of values) onResult?.(value);
    return values;
  }
  if (!Number.isInteger(workers) || workers < 1) throw Error("invalid block worker budget");
  const results = new Array(tasks.length),
    failures = [];
  let next = 0,
    stopped = false;
  const lanes = Array.from(
    { length: Math.min(workers, tasks.length) },
    () => new Worker(new URL("./block-render-worker.mjs", import.meta.url)),
  );
  try {
    await Promise.all(
      lanes.map(
        (worker) =>
          new Promise((resolve) => {
            let pending = null,
              finished = false;
            const finish = () => {
              if (!finished) {
                finished = true;
                resolve();
              }
            };
            const fail = (error) => {
              failures.push({ ordinal: pending ?? next, error });
              stopped = true;
              pending = null;
              finish();
            };
            worker.on("error", fail);
            worker.on("exit", (code) => {
              if (!finished) fail(Error("block worker exited " + code));
            });
            const dispatch = () => {
              if (stopped || signal?.aborted || next === tasks.length) return finish();
              const task = tasks[next++];
              pending = task.ordinal;
              try {
                worker.postMessage({ ...shared, ...task });
              } catch (error) {
                fail(error);
              }
            };
            worker.on("message", (message) => {
              if (finished || message.ordinal !== pending)
                return fail(Error("block reply identity mismatch"));
              const ordinal = pending;
              pending = null;
              if (message.error) {
                failures.push({ ordinal, error: deserializeError(message.error) });
                stopped = true;
              } else {
                results[ordinal] = message.value;
                try {
                  onResult?.(message.value);
                } catch (error) {
                  failures.push({ ordinal, error });
                  stopped = true;
                }
              }
              dispatch();
            });
            dispatch();
          }),
      ),
    );
    if (failures.length) {
      failures.sort((a, b) => a.ordinal - b.ordinal);
      throw failures[0].error;
    }
    signal?.throwIfAborted();
    return results;
  } finally {
    await Promise.all(lanes.map((worker) => worker.terminate()));
  }
}
