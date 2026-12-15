/** Formal-build execution adapter only; portable rendering never imports this
 * worker entry. A worker owns browsers and computation, while the parent owns
 * the command-wide memory/lane permits and publication. */
import { parentPort, workerData } from "node:worker_threads";
import { readlinkSync } from "node:fs";
import { channel } from "node:diagnostics_channel";
import { stop as stopEsbuild } from "esbuild";
import { CompilerSession } from "../../storage/store.mjs";
import { createPreparedRegionMemoScope } from "../../article/regions/prepared-region-memo-store.mjs";
import { prepareNativeMinimapProducer, nativeMinimapProducer } from "../browser/minimap-native-producer.mjs";
import { prepareLiveMinimapDelivery } from "../delivery/minimap-live-delivery.mjs";
import { completedCaptureSession } from "../../output/completed-stage-retention.mjs";

const encodeError = (error) => ({
  name: error?.name ?? "Error",
  message: error?.message ?? String(error),
  stack: error?.stack,
  code: error?.code,
});
const decodeError = (value) =>
  Object.assign(new Error(value?.message ?? "Minimap parent operation failed"), value);
const send = (value) => parentPort.postMessage(value);
let current,
  producer,
  session,
  nextRequest = 0,
  shuttingDown = false,
  shutdownTask;
// Private memo FDs share this worker lifetime, including issued program reuse.
const memoScope = createPreparedRegionMemoScope();
const children = new Set();
channel("child_process").subscribe(({ process: child }) => {
  child.once("spawn", () => {
    children.add(child);
    send({ type: "child", pid: child.pid });
    child.once("exit", () => {
      children.delete(child);
      send({ type: "child-exit", pid: child.pid });
    });
  });
});
const shutdown = () =>
  (shutdownTask ??= (async () => {
    // esbuild.stop() requests termination but does not await child reaping. Keep
    // this thread's libuv loop alive until its own children have really exited.
    const exited = [...children].map((child) =>
      child.exitCode !== null || child.signalCode !== null
        ? Promise.resolve()
        : new Promise((resolve) => child.once("exit", resolve)),
    );
    try {
      await stopEsbuild();
      await Promise.all(exited);
    } finally {
      try {
        await memoScope.close();
      } finally {
        parentPort.close();
      }
    }
  })());
if (process.platform === "linux") {
  const tid = /\/task\/(\d+)$/u.exec(readlinkSync("/proc/thread-self"))?.[1];
  if (tid) send({ type: "thread", tid: Number(tid) });
}
function request(task, method, args, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason);
  const id = ++nextRequest;
  return new Promise((resolve, reject) => {
    const row = {
      resolve,
      reject,
      signal,
      abort() {
        task.requests.delete(id);
        signal?.removeEventListener("abort", row.abort);
        send({ type: "rpc-cancel", task: task.id, id, reason: encodeError(signal.reason) });
        reject(signal.reason);
      },
    };
    task.requests.set(id, row);
    signal?.addEventListener("abort", row.abort, { once: true });
    send({ type: "rpc", task: task.id, id, method, args });
  });
}
async function run(message) {
  const task = { id: message.task, controller: new AbortController(), requests: new Map() };
  current = task;
  const signal = task.controller.signal;
  try {
    if (!session || session.root !== message.root) {
      session = new CompilerSession(message.root, { privateMemo: "minimap-native-leaves" });
      producer = undefined;
    }
    producer ??= await prepareNativeMinimapProducer({
      session,
      issuedPrograms: workerData?.nativeMinimapPrograms,
    });
    if (nativeMinimapProducer(producer).key !== message.producerKey)
      throw Error("Minimap worker producer differs from the frozen command");
    const execution = {
      workers: message.workers,
      async acquireNodeWork({ workingBytes, cpuSlots, signal: claimSignal = signal } = {}) {
        const { permit, cpuSlots: granted } = await request(
          task,
          "acquire-node",
          { workingBytes, cpuSlots },
          claimSignal,
        );
        let released,
          activeCpuSlots = granted;
        return {
          get cpuSlots() {
            return activeCpuSlots;
          },
          async enterCpuPhase({ cpuSlots, signal: phaseSignal = signal }) {
            return (activeCpuSlots = await request(task, "cpu-phase", { permit, cpuSlots }, phaseSignal));
          },
          release() {
            return (released ??= request(task, "release", { permit }));
          },
        };
      },
      async acquireLane({ sourceBytes, signal: claimSignal = signal } = {}) {
        const { permit } = await request(task, "acquire", { sourceBytes }, claimSignal);
        let released;
        // A profile producer can abort before the enclosing page task. Its phase
        // signal stays local; request cancellation crosses the RPC bridge by id.
        return {
          enterCpuPhase: ({ cpuSlots, signal: phaseSignal = signal }) =>
            request(task, "cpu-phase", { permit, cpuSlots }, phaseSignal),
          enterBrowserPhase: ({ signal: phaseSignal = signal, ...options } = {}) =>
            request(task, "browser-phase", { permit, ...options }, phaseSignal),
          enterNodePhase: ({ signal: phaseSignal = signal, ...options } = {}) =>
            request(task, "node-phase", { permit, ...options }, phaseSignal),
          observeResidency: ({ signal: sampleSignal = signal, ...observation }) =>
            request(task, "observe", { permit, observation }, sampleSignal),
          release() {
            return (released ??= request(task, "release", { permit }));
          },
        };
      },
    };
    const result = await prepareLiveMinimapDelivery({
      ...message.options,
      session: completedCaptureSession(
        session,
        message.retainCompletedCapture ? (node) => request(task, "completed-capture", node) : null,
      ),
      producer,
      execution,
      signal,
      onProgress: (value) => send({ type: "progress", task: task.id, value }),
      onProfileFrontierSubmitted: () => send({ type: "profile-frontier-ready", task: task.id }),
      onBrowserPhaseComplete: () => send({ type: "browser-phase-complete", task: task.id }),
      onBrowserProcess: (child) => {
        send({ type: "browser", task: task.id, pid: child.pid });
        child.once("exit", () => send({ type: "browser-exit", task: task.id, pid: child.pid }));
      },
    });
    signal.throwIfAborted();
    send({
      type: "done",
      task: task.id,
      producerKey: nativeMinimapProducer(producer).key,
      value: {
        preparedText: result.preparedText,
        resourceReferences: [...(result.resourceReferences ?? [])],
        product: result.product,
        profileCount: result.profileCount,
        computed: result.computed,
        reused: result.reused,
        timings: result.timings,
      },
    });
  } catch (error) {
    send({ type: "failed", task: task.id, error: encodeError(error) });
  } finally {
    for (const [id, row] of task.requests) {
      row.signal?.removeEventListener("abort", row.abort);
      row.reject(signal.reason ?? Error("Minimap worker task finished"));
      send({
        type: "rpc-cancel",
        task: task.id,
        id,
        reason: encodeError(signal.reason ?? Error("Minimap worker task finished")),
      });
    }
    task.requests.clear();
    if (current === task) current = undefined;
    if (shuttingDown) await shutdown();
  }
}
parentPort.on("message", (message) => {
  if (message.type === "shutdown") {
    shuttingDown = true;
    if (current) current.controller.abort(Error("Minimap page worker shutting down"));
    else void shutdown();
    return;
  }
  if (message.type === "run") {
    if (current) {
      send({
        type: "failed",
        task: message.task,
        error: encodeError(Error("Minimap worker is already active")),
      });
      return;
    }
    void memoScope.run(() => run(message));
    return;
  }
  if (!current || message.task !== current.id) return;
  if (message.type === "abort") {
    current.controller.abort(decodeError(message.reason));
    return;
  }
  if (message.type === "rpc-result") {
    const row = current.requests.get(message.id);
    if (!row) return;
    current.requests.delete(message.id);
    row.signal?.removeEventListener("abort", row.abort);
    if (message.error) row.reject(decodeError(message.error));
    else row.resolve(message.value);
  }
});
