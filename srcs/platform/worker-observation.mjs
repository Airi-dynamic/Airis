/** Per-dispatch observation channel, separate from results and artifact leases. */
import { MessageChannel, receiveMessageOnPort } from "node:worker_threads";
import { randomUUID } from "node:crypto";
import { progressEnabled, emitProgress, progressContext, withObservationContext } from "./task-progress.mjs";
const LIMIT = 256 * 1024;
export function createWorkerObservation(parent) {
  if (!progressEnabled()) return null;
  const { port1, port2 } = new MessageChannel(),
    credit = new SharedArrayBuffer(4),
    capacity = new Int32Array(credit);
  const job = randomUUID(),
    scope = progressContext();
  let closed = false;
  const ended = new Set();
  Atomics.store(capacity, 0, LIMIT / 2);
  const accept = (frame) => {
    if (closed || frame?.job !== job) return;
    if (frame.bytes) Atomics.add(capacity, 0, frame.bytes);
    if (frame.event.type === "end") {
      if (ended.has(frame.event.id)) return;
      ended.add(frame.event.id);
      if (ended.size > 64) ended.delete(ended.values().next().value);
    }
    try {
      (scope.sink ?? emitProgress)(frame.event);
    } catch {
      /* Observation only. */
    }
  };
  port1.on("message", accept);
  port1.unref();
  return {
    data: { port: port2, credit, job, parent: parent ?? scope.parent ?? process.env.DOCS_TASK_PARENT },
    transfer: port2,
    final(frames) {
      // Results and progress travel over independent ports. Drain the
      // worker's last messages before replaying the bounded fallback.
      if (closed) return;
      let frame;
      while ((frame = receiveMessageOnPort(port1))) accept(frame.message);
      if (Array.isArray(frames)) for (const event of frames.slice(0, 64)) accept({ job, event });
    },
    close() {
      closed = true;
      port1.close();
    },
  };
}
export async function withWorkerObservation(data, operation) {
  if (!data?.port) return operation();
  const capacity = new Int32Array(data.credit),
    pending = new Map(),
    final = new Map();
  let last = 0,
    closed = false,
    warned = false;
  const write = (event) => {
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (bytes > 4096 || Atomics.load(capacity, 0) < bytes) return false;
    Atomics.sub(capacity, 0, bytes);
    try {
      data.port.postMessage({ job: data.job, event, bytes });
      return true;
    } catch {
      Atomics.add(capacity, 0, bytes);
      return false;
    }
  };
  const sink = (event) => {
    if (closed) return;
    if (event.type === "update") {
      pending.set(event.id, event);
      // A synchronous parse can occupy the worker before another frame or
      // timer can run. Deliver its explanation before coalescing counters.
      if (performance.now() - last < 125 && event.observation?.capability !== "opaque") return;
    } else {
      const update = pending.get(event.id);
      if (update && write(update)) pending.delete(event.id);
      if (event.type === "end") final.set(event.id, event);
      if (!write(event)) pending.set(event.id, event);
    }
    last = performance.now();
    for (const [key, value] of pending) if (write(value)) pending.delete(key);
    // Invocation maps are bounded too, including during an unresponsive parent.
    const sizeOf = (values) =>
      [...values.values()].reduce((sum, event) => sum + Buffer.byteLength(JSON.stringify(event)), 0);
    while (pending.size > 64 || sizeOf(pending) > LIMIT / 4) {
      pending.delete(pending.keys().next().value);
      if (!warned) {
        warned = true;
        write({
          version: 1,
          type: "diagnostic",
          level: "warning",
          code: "OBSERVATION_BACKPRESSURE",
          message: "worker 观察队列达到预算；任务结果继续独立交付",
        });
      }
    }
    while (final.size > 64 || sizeOf(final) > LIMIT / 4) final.delete(final.keys().next().value);
  };
  try {
    return await withObservationContext(sink, data.parent, operation, true);
  } finally {
    for (const e of pending.values()) write(e);
    data.final = [...final.values()];
    closed = true;
    data.port.close();
  }
}
export const workerObservationFinal = (data) => data?.final;
