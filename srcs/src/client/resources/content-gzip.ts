import { gunzip } from "fflate";

const trace = typeof location !== "undefined" && new URL(location.href).searchParams.has("reader-timing");
const timing = { count: 0, summedMs: 0 };
export function contentGzipTimings(before = { count: 0, summedMs: 0 }) {
  return trace
    ? { count: timing.count - before.count, summedMs: timing.summedMs - before.summedMs }
    : undefined;
}

/** Keep a procedural mirror's existing worker lane cancellable. Terminating
 * its worker must also settle the waiter so the next source can prepare. */
export function inflateContentTextInWorker(bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    let settled = false,
      stop: (() => void) | undefined;
    const finish = (deliver: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      try {
        if (signal?.aborted) reject(signal.reason);
        else deliver();
      } catch (error) {
        reject(error);
      }
    };
    const abort = () => {
      stop?.();
      finish(() => reject(signal?.reason));
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      stop = gunzip(bytes, (error, data) =>
        finish(() => (error ? reject(error) : resolve(new TextDecoder().decode(data)))),
      );
    } catch (error) {
      finish(() => reject(error));
    }
  });
}

/** Use the browser's asynchronous gzip pipeline for immutable text. Creating a
 * new JavaScript worker per nearby shard made cold viewport preparation compete
 * with input and font setup. The fallback retains older portable browsers. */
export async function inflateContentText(bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
  if (!trace) return inflateText(bytes, signal);
  const started = performance.now();
  try {
    return await inflateText(bytes, signal);
  } finally {
    timing.count++;
    timing.summedMs += performance.now() - started;
  }
}

async function inflateText(bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  if (typeof DecompressionStream === "undefined") return inflateContentTextInWorker(bytes, signal);
  // These bytes are already owned. Avoid a second Blob backing store, which
  // WebKit can refuse to read for an ordinary file-origin document.
  const source = new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(bytes as Uint8Array<ArrayBuffer>);
      controller.close();
    },
  });
  const reader = source
    .pipeThrough(new DecompressionStream("gzip"))
    .pipeThrough(new TextDecoderStream())
    .getReader();
  const cancel = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const parts: string[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) return parts.join("");
      parts.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
