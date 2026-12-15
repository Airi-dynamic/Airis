/** Page computation has independent event loops. The sole command scheduler
 * still owns every page/lane/memory permit and all output transactions. */
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { nativeMinimapProducer } from "../browser/minimap-native-producer.mjs";
import { prepareLiveMinimapDelivery } from "../delivery/minimap-live-delivery.mjs";
import { completedCaptureSession } from "../../output/completed-stage-retention.mjs";
import { withMinimapFragmentRecovery } from "../source/minimap-fragment-pack.mjs";

const encodeError = (error) => ({
  name: error?.name ?? "Error",
  message: error?.message ?? String(error),
  stack: error?.stack,
  code: error?.code,
});
const decodeError = (value) => Object.assign(new Error(value?.message ?? "Minimap worker failed"), value);
async function processIdentity(pid) {
  const text = await readFile("/proc/" + pid + "/stat", "utf8").catch((error) => {
    if (error.code === "ENOENT" || error.code === "ESRCH") return null;
    throw error;
  });
  if (!text) return null;
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  return { pid, start: fields[19], state: fields[0] };
}
async function ownedChildren(slot) {
  const found = new Map(
    await Promise.all([...slot.browsers].map(async ([pid, identity]) => [pid, await identity])),
  );
  if (process.platform === "linux" && slot.tid) {
    const text = await readFile("/proc/" + process.pid + "/task/" + slot.tid + "/children", "utf8").catch(
      (error) => {
        if (error.code === "ENOENT" || error.code === "ESRCH") return "";
        throw error;
      },
    );
    for (const pid of text.trim().split(/\s+/u).filter(Boolean).map(Number))
      if (!found.has(pid)) found.set(pid, await processIdentity(pid));
  }
  return found;
}
async function killOwned(identities) {
  for (const [pid, before] of identities) {
    if (!before) continue;
    const now = await processIdentity(pid);
    if (!now || now.state === "Z" || before.start !== now.start) continue;
    try {
      process.kill(-pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
  }
  // Do not release memory quotes while an owned browser root is still live.
  for (let attempt = 0; attempt < 80; attempt++) {
    const live = await Promise.all(
      [...identities].map(async ([pid, before]) => {
        const now = before && (await processIdentity(pid));
        return now && now.state !== "Z" && now.start === before.start;
      }),
    );
    if (!live.some(Boolean)) return;
    await delay(25);
  }
  throw Error("Owned minimap worker processes did not exit after SIGKILL");
}
export function createMinimapPagePool({ execution, signal, onOwnedProcess, retainIdle = true }) {
  const completedCapture = (options, node) =>
    options.onCompletedCapture?.(node, (operation) =>
      withMinimapFragmentRecovery(
        { session: options.session, previousProduct: options.previousProduct, pageName: options.pageName },
        (session) => operation(session.store),
      ),
    );
  // Other platforms keep their existing execution path until process ownership
  // can be authenticated there as strongly as Linux PID/start-time identities.
  if (process.platform !== "linux")
    return {
      prepare: (options) =>
        prepareLiveMinimapDelivery({
          ...options,
          session: completedCaptureSession(
            options.session,
            options.onCompletedCapture ? (node) => completedCapture(options, node) : null,
          ),
        }),
      async close() {},
    };
  const limit = Math.max(1, execution.workers),
    slots = new Set(),
    queue = [],
    finishing = new Set();
  let nextTask = 0,
    slotEpoch = 0,
    closed = false,
    closing,
    cleanupFailure;
  const post = (slot, value) => {
    if (!slot.dead) slot.worker.postMessage(value);
  };
  const track = (operation) => {
    finishing.add(operation);
    void operation.then(
      () => finishing.delete(operation),
      (error) => {
        cleanupFailure ??= error;
        finishing.delete(operation);
      },
    );
    return operation;
  };
  const cleanupTask = async (task) => {
    task.live = false;
    clearTimeout(task.timer);
    task.signal?.removeEventListener("abort", task.onAbort);
    task.controller.abort(Error("Minimap page task finished"));
    execution.submitProfileFrontier?.(task);
    for (const request of task.requests.values()) request.controller.abort(task.controller.signal.reason);
    // Abort and drain acquisition before taking its retained permit. A grant
    // racing cancellation releases itself without ever starting a worker.
    const initial = await Promise.allSettled([task.initialPending]);
    await Promise.allSettled([...task.requests.values()].map((request) => request.pending));
    const permits = [...task.permits.values(), ...(task.initialPermit ? [task.initialPermit] : [])];
    task.initialPermit = undefined;
    task.permits.clear();
    const released = await Promise.allSettled(permits.map((permit) => permit.release()));
    const failure = [...initial, ...released].find((row) => row.status === "rejected");
    if (failure) throw failure.reason;
  };
  const retire = (slot, graceful = false) =>
    (slot.retiring ??= track(
      (async () => {
        slot.dead = true;
        slots.delete(slot);
        let owned = new Map();
        const merge = async () => {
          for (const [pid, identity] of await ownedChildren(slot))
            if (!owned.has(pid)) owned.set(pid, identity);
        };
        try {
          await merge();
        } finally {
          let exited = false,
            timer;
          const exit = new Promise((resolve) =>
            slot.worker.once("exit", () => {
              exited = true;
              resolve();
            }),
          );
          if (graceful) {
            try {
              slot.worker.postMessage({ type: "shutdown" });
              await Promise.race([
                exit,
                new Promise((resolve) => {
                  timer = setTimeout(resolve, 2000);
                }),
              ]);
            } finally {
              clearTimeout(timer);
            }
          }
          const stopped = exited ? exit : slot.worker.terminate();
          try {
            await merge();
          } finally {
            await stopped;
            await merge();
            await killOwned(owned);
            slot.browsers.clear();
          }
        }
      })().then(() => {
        slotEpoch++;
        pump();
      }),
    ));
  const finish = (slot, task, error, value) => {
    if (task.finishing) return;
    task.finishing = true;
    void track(
      (async () => {
        try {
          try {
            if (error || task.controller.signal.aborted) await retire(slot, true);
          } finally {
            await cleanupTask(task);
          }
          if (slot.task === task) {
            slot.task = undefined;
            if (!slot.dead) slotEpoch++;
          }
          // A body pipeline may wait minutes for its next closed page. Keep a
          // worker for already queued input; otherwise release its real isolate,
          // memo connections and child runtimes before returning the page permit.
          if (!retainIdle && !slot.dead && !queue.length) await retire(slot, true);
          if (error) task.reject(error);
          else if (task.signal?.aborted) task.reject(task.signal.reason);
          else task.resolve({ ...value, resourceReferences: new Map(value.resourceReferences) });
        } catch (cleanupError) {
          task.reject(
            error
              ? new AggregateError(
                  [error, cleanupError],
                  error.message + "; minimap cleanup failed: " + cleanupError.message,
                )
              : cleanupError,
          );
        } finally {
          if (!slot.dead) slot.worker.unref();
          pump();
        }
      })(),
    );
  };
  const cancel = (task, reason) => {
    if (task.finishing) return;
    task.controller.abort(reason);
    const at = queue.indexOf(task);
    if (at >= 0 || !task.slot) {
      if (at >= 0) queue.splice(at, 1);
      task.finishing = true;
      void track(cleanupTask(task).then(() => task.reject(reason), task.reject));
      return;
    }
    try {
      post(task.slot, { type: "abort", task: task.id, reason: encodeError(reason) });
    } catch (error) {
      finish(task.slot, task, error);
      return;
    }
    task.timer ??= setTimeout(() => finish(task.slot, task, reason), 5000);
    task.timer.unref();
  };
  const rpc = (slot, task, message) => {
    const request = { controller: new AbortController() };
    task.requests.set(message.id, request);
    request.pending = (async () => {
      let value;
      if (message.method === "acquire") {
        // Transfer the pre-admitted first lane synchronously, before another
        // profile's concurrent RPC can acquire it. Never hold it and claim again.
        let permit = task.initialPermit;
        if (permit) {
          task.initialPermit = undefined;
          task.permits.set(message.id, permit);
          // The current worker passes the identical HTML byte count. If a future
          // adapter changes that input, relinquish the old claim before readmitting.
          if (message.args.sourceBytes !== task.initialSourceBytes) {
            await permit.release();
            task.permits.delete(message.id);
            permit = undefined;
          }
        }
        if (!permit)
          permit = await execution.acquireLane({
            owner: task,
            sourceBytes: message.args.sourceBytes,
            signal: AbortSignal.any([task.controller.signal, request.controller.signal]),
            lifetimeSignal: task.controller.signal,
          });
        if (!task.live || request.controller.signal.aborted || task.controller.signal.aborted) {
          task.permits.delete(message.id);
          try {
            await permit.release();
          } catch (error) {
            cleanupFailure ??= error;
            throw error;
          }
          throw request.controller.signal.reason ?? task.controller.signal.reason;
        }
        task.permits.set(message.id, permit);
        value = { permit: message.id };
      } else if (message.method === "acquire-node") {
        const permit = await execution.acquireNodeWork({
          workingBytes: message.args.workingBytes,
          cpuSlots: message.args.cpuSlots,
          signal: AbortSignal.any([task.controller.signal, request.controller.signal]),
          lifetimeSignal: task.controller.signal,
        });
        if (!task.live || request.controller.signal.aborted || task.controller.signal.aborted) {
          try {
            await permit.release();
          } catch (error) {
            cleanupFailure ??= error;
            throw error;
          }
          throw request.controller.signal.reason ?? task.controller.signal.reason;
        }
        task.permits.set(message.id, permit);
        value = { permit: message.id, cpuSlots: permit.cpuSlots };
      } else if (message.method === "cpu-phase") {
        const permit = task.permits.get(message.args.permit);
        if (!permit) throw Error("Missing owned minimap CPU phase permit");
        value = await permit.enterCpuPhase({
          cpuSlots: message.args.cpuSlots,
          signal: AbortSignal.any([task.controller.signal, request.controller.signal]),
        });
      } else if (message.method === "browser-phase") {
        const permit = task.permits.get(message.args.permit);
        if (!permit) throw Error("Missing owned minimap browser phase permit");
        await permit.enterBrowserPhase({
          prepared: message.args.prepared,
          bytes: message.args.bytes,
          signal: AbortSignal.any([task.controller.signal, request.controller.signal]),
        });
      } else if (message.method === "node-phase") {
        const permit = task.permits.get(message.args.permit);
        if (!permit) throw Error("Missing owned minimap phase permit");
        await permit.enterNodePhase({
          workingBytes: message.args.workingBytes,
          pending: message.args.pending === true,
          signal: AbortSignal.any([task.controller.signal, request.controller.signal]),
        });
      } else if (message.method === "observe") {
        const permit = task.permits.get(message.args.permit);
        if (permit)
          await permit.observeResidency({
            ...message.args.observation,
            signal: AbortSignal.any([task.controller.signal, request.controller.signal]),
          });
      } else if (message.method === "completed-capture") {
        await completedCapture(task.options, message.args);
      } else if (message.method === "release") {
        const permit = task.permits.get(message.args.permit);
        task.permits.delete(message.args.permit);
        await permit?.release();
      } else throw Error("Unknown minimap worker execution operation");
      if (task.live && slot.task === task)
        post(slot, { type: "rpc-result", task: task.id, id: message.id, value });
    })()
      .catch((error) => {
        if (task.live && slot.task === task)
          post(slot, { type: "rpc-result", task: task.id, id: message.id, error: encodeError(error) });
      })
      .finally(() => task.requests.delete(message.id));
    void request.pending.catch((error) => cancel(task, error));
  };
  const observeOwned = (slot, pid) => {
    const task = slot.task;
    const failed = (error) => {
      cleanupFailure ??= error;
      if (task && slot.task === task && !task.finishing) cancel(task, error);
      else void retire(slot);
    };
    // Keep the authenticated identity even if an observer fails: cleanup must
    // still retire this process before the enclosing graph releases its wave.
    const observed = processIdentity(pid)
      .then(async (identity) => {
        if (identity)
          try {
            await onOwnedProcess?.(identity);
          } catch (error) {
            failed(error);
          }
        return identity;
      })
      .catch((error) => {
        failed(error);
        return null;
      });
    slot.browsers.set(pid, observed);
  };
  function launch(task) {
    const worker = new Worker(new URL("./minimap-page-worker.mjs", import.meta.url), {
        workerData: {
          nativeMinimapPrograms: {
            kind: "native-minimap-issued-programs",
            version: 1,
            snapshot: process.env.AIRI_COMMAND_INPUT_SNAPSHOT ?? null,
            sourceRoot: fileURLToPath(new URL("../../../../", import.meta.url)),
            artifactRoot: task.options.session.root,
            references: nativeMinimapProducer(task.options.producer).programReferences,
          },
        },
      }),
      slot = { worker, browsers: new Map() };
    slots.add(slot);
    worker.on("message", (message) => {
      if (message.type === "thread") {
        slot.tid = message.tid;
        return;
      }
      if (message.type === "browser-exit" || message.type === "child-exit") {
        slot.browsers.delete(message.pid);
        return;
      }
      if (message.type === "child") {
        observeOwned(slot, message.pid);
        return;
      }
      const task = slot.task;
      if (!task || message.task !== task.id) return;
      if (message.type === "browser") {
        observeOwned(slot, message.pid);
        return;
      }
      if (message.type === "profile-frontier-ready") {
        execution.submitProfileFrontier?.(task);
        return;
      }
      if (message.type === "browser-phase-complete") {
        if (!task.browserComplete) {
          task.browserComplete = true;
          pump();
        }
        return;
      }
      if (message.type === "progress") {
        try {
          task.options.onProgress?.(message.value);
        } catch (error) {
          cancel(task, error);
        }
        return;
      }
      if (message.type === "rpc") {
        rpc(slot, task, message);
        return;
      }
      if (message.type === "rpc-cancel") {
        task.requests.get(message.id)?.controller.abort(decodeError(message.reason));
        const permit = task.permits.get(message.id);
        if (permit) {
          task.permits.delete(message.id);
          void track(permit.release());
        }
        return;
      }
      if (message.type === "failed") {
        finish(slot, task, decodeError(message.error));
        return;
      }
      if (message.type === "done") {
        if (message.producerKey !== task.producerKey)
          finish(slot, task, Error("Minimap worker returned a different frozen producer"));
        else
          finish(
            slot,
            task,
            task.controller.signal.aborted ? task.controller.signal.reason : undefined,
            message.value,
          );
      }
    });
    worker.on("error", (error) => {
      if (slot.task) finish(slot, slot.task, error);
      else void retire(slot);
    });
    worker.on("exit", (code) => {
      if (!slot.dead) {
        if (slot.task)
          finish(slot, slot.task, Error("Minimap page worker exited before completion (" + code + ")"));
        else void retire(slot);
      }
    });
    worker.unref();
    return slot;
  }
  const workerCapacity = () => slots.size < limit || [...slots].some((slot) => !slot.task && !slot.dead);
  function requestInitial(task) {
    let failed = false;
    task.initialWaiting = true;
    task.initialSourceBytes = Buffer.byteLength(task.options.html);
    task.initialPending = Promise.resolve()
      .then(() =>
        execution.acquireLane({
          owner: task,
          sourceBytes: task.initialSourceBytes,
          signal: task.controller.signal,
          lifetimeSignal: task.controller.signal,
          firstLane: task,
        }),
      )
      .then(
        async (permit) => {
          if (closed || !task.live || task.finishing || task.controller.signal.aborted) {
            await permit.release();
            return;
          }
          task.initialPermit = permit;
          pump();
          // Global admission may complete after all worker slots became busy. Do
          // not reserve an unusable lane ahead of an active worker's next profile.
          if (!task.slot && task.initialPermit === permit) {
            task.initialPermit = undefined;
            task.blockedSlotEpoch = slotEpoch;
            await permit.release();
          }
        },
        (error) => {
          if (!task.controller.signal.aborted) throw error;
        },
      )
      .catch((error) => {
        failed = true;
        if (!task.finishing) cancel(task, error);
        throw error;
      })
      .finally(() => {
        task.initialWaiting = false;
        // Retry only after an actual slot retirement/completion. The epoch also
        // catches that event racing this release; grant/release cannot wake itself.
        if (
          !failed &&
          !closed &&
          task.live &&
          !task.finishing &&
          !task.slot &&
          task.blockedSlotEpoch < slotEpoch &&
          workerCapacity()
        )
          pump();
      });
    void task.initialPending.catch((error) => {
      if (!task.finishing) cancel(task, error);
    });
  }
  function pump() {
    if (closed || signal?.aborted || !workerCapacity()) return;
    // Keep all candidates visible while some worker capacity exists. Excess
    // grants release rather than occupying a lane without an executable task.
    for (const task of queue)
      if (
        !task.finishing &&
        !task.initialWaiting &&
        !task.initialPermit &&
        (task.blockedSlotEpoch === undefined || task.blockedSlotEpoch < slotEpoch)
      )
        requestInitial(task);
    while (queue.length) {
      // Every queued page is visible to global lane backfill without creating
      // its producer/V8/esbuild worker. Start only candidates already admitted.
      const at = queue.findIndex((task) => task.initialPermit);
      if (at < 0) return;
      const task = queue[at];
      if (task.signal?.aborted) {
        cancel(task, task.signal.reason);
        continue;
      }
      let slot = [...slots].find((slot) => !slot.task && !slot.dead);
      if (!slot) {
        if (slots.size >= limit) return;
        try {
          slot = launch(task);
        } catch (error) {
          cancel(task, error);
          continue;
        }
      }
      queue.splice(at, 1);
      slot.task = task;
      task.slot = slot;
      slot.worker.ref();
      try {
        task.options.onProgress?.({
          phase: "native-page-pool",
          workers: slots.size,
          limit,
          browserActive: [...slots].filter((slot) => slot.task && !slot.task.browserComplete).length,
          nodeActive: [...slots].filter((slot) => slot.task?.browserComplete).length,
          queued: queue.length,
          admittedQueued: queue.filter((task) => task.initialPermit).length,
        });
      } catch (error) {
        finish(slot, task, error);
        continue;
      }
      try {
        post(slot, {
          type: "run",
          task: task.id,
          root: task.options.session.root,
          producerKey: task.producerKey,
          workers: execution.workers,
          retainCompletedCapture: Boolean(task.options.onCompletedCapture),
          options: {
            html: task.options.html,
            css: task.options.css,
            layouts: task.options.layouts,
            pageName: task.options.pageName,
            nativeDemand: task.options.nativeDemand,
            previousProduct: task.options.previousProduct,
            inline: task.options.inline,
            materializeResources: false,
          },
        });
      } catch (error) {
        finish(slot, task, error);
      }
    }
  }
  const abort = () => {
    for (const task of [...queue, ...[...slots].map((slot) => slot.task).filter(Boolean)])
      cancel(task, signal.reason);
  };
  signal?.addEventListener("abort", abort, { once: true });
  return {
    prepare(options) {
      if (closed || signal?.aborted || options.signal?.aborted)
        return Promise.reject(options.signal?.reason ?? signal?.reason ?? Error("Minimap page pool closed"));
      return new Promise((resolve, reject) => {
        const task = {
          id: ++nextTask,
          options,
          signal: options.signal,
          producerKey: nativeMinimapProducer(options.producer).key,
          resolve,
          reject,
          controller: new AbortController(),
          requests: new Map(),
          permits: new Map(),
          initialPermit: undefined,
          initialWaiting: false,
          live: true,
        };
        task.onAbort = () => cancel(task, task.signal.reason);
        task.signal?.addEventListener("abort", task.onAbort, { once: true });
        queue.push(task);
        pump();
      });
    },
    close() {
      return (closing ??= (async () => {
        closed = true;
        signal?.removeEventListener("abort", abort);
        for (const task of [...queue, ...[...slots].map((slot) => slot.task).filter(Boolean)])
          cancel(task, Error("Minimap page pool closed"));
        while (slots.size || finishing.size) {
          for (const slot of [...slots]) if (!slot.task) void retire(slot, true);
          const active = [...finishing];
          if (active.length) await Promise.allSettled(active);
          else await delay(10);
        }
        if (cleanupFailure) throw cleanupFailure;
      })());
    },
  };
}

export { killOwned as reapMinimapProcesses };
