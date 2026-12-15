import "../../storage/store.mjs";
import { parentPort } from "node:worker_threads";
import { getHeapStatistics } from "node:v8";
import { serializeError } from "../../execution/diagnostics.mjs";
import { executeBlockTask, prepareBlockSemanticPage } from "./block-task.mjs";

import { createPreparedRegionMemoScope } from "../regions/prepared-region-memo-store.mjs";
import { releaseFreshSemanticBlock } from "../../semantic/blocks/semantic-block-ir.mjs";

// This worker belongs to one live block pool. The owning pool joins every
// worker before releasing its artifact reader lease; no FD crosses builds.
const memoScope = createPreparedRegionMemoScope();
let active = false;
parentPort.on("message", (task) =>
  memoScope.run(async () => {
    if (active || !Number.isSafeInteger(task.ordinal)) throw Error("invalid block task dispatch");
    active = true;
    let freshBlock;
    try {
      const value =
        task.kind === "reading-render-batch"
          ? await (await import("../../reader/reading-render-batch.mjs")).prepareReadingRenderBatch(task)
          : await executeBlockTask(task, {
              onFreshBlock:
                task.prepareSemanticPage && task.kind === undefined
                  ? (token) => {
                      freshBlock = token;
                    }
                  : undefined,
            });
      if (
        task.prepareSemanticPage &&
        task.kind === undefined &&
        Array.isArray(value.block?.palette) &&
        value.block.palette.every((rule) => typeof rule === "string")
      ) {
        // The next stage owns CAS references, palette rules and optionally its
        // fresh normalized HTML, not the structured-cloned source AST.
        delete task.node;
        await prepareBlockSemanticPage(value, {
          ordinal: task.ordinal,
          analysisKey: task.analysisKey,
          cacheRoot: task.cacheRoot,
          force: task.semanticPageForce,
          admittedWorkerBytes: task.admittedWorkerBytes,
          freshBlock,
        });
      }
      // The result and current task remain live under the caller's P until this
      // message is accepted. Report this isolate's actual residency here rather
      // than adding a second cross-worker request after every completed region.
      parentPort.postMessage({
        ticket: task.ticket,
        ordinal: task.ordinal,
        value,
        workerMemoryStatistics: getHeapStatistics(),
      });
    } catch (error) {
      parentPort.postMessage({ ticket: task.ticket, ordinal: task.ordinal, error: serializeError(error) });
    } finally {
      releaseFreshSemanticBlock(freshBlock);
      active = false;
    }
  }),
);
