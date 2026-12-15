import workerSource from "virtual:diagram-worker-source";
import { DEFAULTS } from "../reader/preferences/defaults";
import { portableIndexCodec } from "../../shared/search/index-codec.mjs";
import { decodeInlinePayloadAsync } from "../../shared/wire/inline-payload.mjs";
import { cachedDiagramPartition } from "./layout/diagram-layout-cache";
import type { DiagramLayoutRequest, DiagramLayoutResult } from "./layout/diagram-layout-types";
import { needsDiagramPartitions } from "./layout/diagram-partition-layout";
import type { DiagramLayoutProgress } from "./layout/diagram-paged-layout";
// A diagram can display an existing layout without running ELK. Decode only
// on first use, and hash the same source text that will run in the Worker.
const lifetime = new AbortController();
let sourceJob: Promise<string> | undefined;
function layoutSource(): Promise<string> {
  return (sourceJob ??= decodeInlinePayloadAsync(workerSource, lifetime.signal));
}
let runtimeIdentity: Promise<string> | undefined;
function layoutRuntimeIdentity(source: string) {
  return (runtimeIdentity ??= (async () => {
    const bytes = portableIndexCodec.utf8(source);
    if (crypto.subtle) {
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      return [...digest].map((value) => value.toString(16).padStart(2, "0")).join("");
    }
    return portableIndexCodec.digest(bytes);
  })());
}

type Job = {
  id: number;
  payload: Record<string, unknown>;
  signal: AbortSignal;
  resolve(value: unknown): void;
  reject(error: unknown): void;
  cancel(): void;
  timer?: number;
  progress?: (value: DiagramLayoutProgress) => void;
};
type WorkerSession = { worker: Worker; url: string; ready: Promise<void>; reject(error: unknown): void };
const jobs = new Map<number, Job>();
let serial = 0,
  active = 0,
  session: WorkerSession | undefined;

function stopWorker(error: unknown) {
  const previous = session;
  session = undefined;
  previous?.reject(error);
  previous?.worker.terminate();
  if (previous?.url) URL.revokeObjectURL(previous.url);
}
function finish(job: Job, value: unknown, failed = false) {
  if (jobs.get(job.id) !== job) return;
  jobs.delete(job.id);
  clearTimeout(job.timer);
  job.signal.removeEventListener("abort", job.cancel);
  if (active === job.id) active = 0;
  if (failed) job.reject(value);
  else job.resolve(value);
  void pump();
}
function timeLayoutTask(job: Job) {
  clearTimeout(job.timer);
  job.timer = window.setTimeout(() => {
    const error = Error(
      `布局超过 ${Math.round(DEFAULTS.diagram.workerTimeoutMs / 1000)} 秒，已重建图形 Worker`,
    );
    stopWorker(error);
    finish(job, error, true);
  }, DEFAULTS.diagram.workerTimeoutMs);
}
function workerSession(source: string): WorkerSession {
  lifetime.signal.throwIfAborted();
  if (session) return session;
  const url = import.meta.env?.DEV
    ? ""
    : URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  const worker = url
    ? new Worker(url, { name: "airi-diagram" })
    : new Worker(new URL("./diagram-worker.ts", import.meta.url), { name: "airi-diagram", type: "module" });
  let resolve!: () => void, reject!: (error: unknown) => void;
  const ready = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  const current = { worker, url, ready, reject };
  session = current;
  worker.addEventListener("message", (event) => {
    if (session !== current) return;
    const message = event.data;
    if (message?.type === "ready") {
      resolve();
      return;
    }
    const job = jobs.get(message?.requestId);
    if (job?.payload.pagedInput && message?.type === "layout-task") {
      clearTimeout(job.timer);
      if (message.active) timeLayoutTask(job);
      return;
    }
    if (job?.payload.pagedInput && message?.type === "progress") {
      job.progress?.(message.progress);
      return;
    }
    if (message?.type !== "result" && message?.type !== "error") return;
    if (job)
      finish(
        job,
        message.type === "result" ? message.result : Error(message.error || "图形布局失败"),
        message.type === "error",
      );
  });
  worker.addEventListener(
    "error",
    (event) => {
      if (session !== current) return;
      const error = Error(event.message || "图形 Worker 启动失败"),
        job = jobs.get(active);
      stopWorker(error);
      if (job) finish(job, error, true);
    },
    { once: true },
  );
  worker.postMessage({ type: "init" });
  return current;
}

/** A selected graph can start the existing runtime while its actual member
 * sizes are prepared. This creates no layout job or queue ownership. */
export async function prepareDiagramLayoutWorker(): Promise<void> {
  const source = await layoutSource();
  const current = workerSession(source);
  await Promise.all([current.ready, layoutRuntimeIdentity(source)]);
}

// Small native graphs consist of one ELK task. Look up that task before
// starting a worker, using the same verified cache as a larger graph's
// partitions. Only geometry travels across pages. Member content, camera
// and interactions are rebuilt by the current controller.
export async function requestNativeLayout(
  input: Omit<DiagramLayoutRequest, "type" | "requestId" | "layoutRuntime">,
  signal: AbortSignal,
): Promise<{ result: DiagramLayoutResult; reused: boolean }> {
  let reused = true;
  const compute = () => {
    reused = false;
    return requestDiagramLayout<DiagramLayoutResult>(input, signal);
  };
  if (
    import.meta.env?.DEV ||
    needsDiagramPartitions(input.nodes.length, input.spec.edges.length, input.spec.groups.length)
  )
    return { result: await compute(), reused: false };
  signal.throwIfAborted();
  const runtime = await layoutRuntimeIdentity(await layoutSource());
  signal.throwIfAborted();
  const result = await cachedDiagramPartition({ runtime, native: input }, compute);
  signal.throwIfAborted();
  return { result, reused };
}

/** Only the active request is cloned into ELK. Superseded or evicted owners
 * leave the queue immediately. Cancelling active synchronous ELK terminates
 * that worker, while other owners keep their queued requests. */
async function pump() {
  if (active || !jobs.size) return;
  const job = jobs.values().next().value!;
  active = job.id;
  try {
    const source = await layoutSource();
    job.signal.throwIfAborted();
    const current = workerSession(source);
    const [, layoutRuntime] = await Promise.all([current.ready, layoutRuntimeIdentity(source)]);
    job.signal.throwIfAborted();
    if (jobs.get(job.id) !== job || session !== current) return;
    // Global external work has no document-size timeout. Only each bounded
    // synchronous ELK execution owns this timer; cancellation still terminates
    // the current Worker and removes superseded queued jobs immediately.
    if (!job.payload.pagedInput) timeLayoutTask(job);
    current.worker.postMessage({ ...job.payload, layoutRuntime, type: "layout", requestId: job.id });
  } catch (error) {
    finish(job, error, true);
  }
}
export function requestDiagramLayout<T>(
  payload: Record<string, unknown>,
  signal: AbortSignal,
  progress?: (value: DiagramLayoutProgress) => void,
): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const job: Job = {
      id: ++serial,
      payload,
      signal,
      progress,
      resolve: (value) => resolve(value as T),
      reject,
      cancel() {
        const reason = signal.reason ?? new DOMException("图形布局已取消", "AbortError");
        if (active === job.id) stopWorker(reason);
        finish(job, reason, true);
      },
    };
    jobs.set(job.id, job);
    signal.addEventListener("abort", job.cancel, { once: true });
    void pump();
  });
}
addEventListener("pagehide", (event) => {
  if (event.persisted) return;
  const error = new DOMException("页面已销毁", "AbortError");
  lifetime.abort(error);
  stopWorker(error);
  const pending = [...jobs.values()];
  jobs.clear();
  active = 0;
  for (const job of pending) {
    clearTimeout(job.timer);
    job.signal.removeEventListener("abort", job.cancel);
    job.reject(error);
  }
});
