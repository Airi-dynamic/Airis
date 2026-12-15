let channel: MessageChannel | undefined;
const waiting: (() => void)[] = [];
if (typeof addEventListener === "function")
  addEventListener("pagehide", () => {
    channel?.port1.close();
    channel?.port2.close();
    channel = undefined;
    for (const resolve of waiting.splice(0)) resolve();
  });

/** Yield a task so input/cancellation can run. Browsers without Scheduler use
 * a message task instead of accumulating nested or background timer delays. */
export function yieldReaderTask(): Promise<void> {
  const scheduler = (
    globalThis as typeof globalThis & {
      scheduler?: { yield?: () => Promise<void> };
    }
  ).scheduler;
  if (scheduler?.yield) return scheduler.yield();
  if (typeof window === "undefined" || typeof MessageChannel === "undefined")
    return new Promise((resolve) => setTimeout(resolve, 0));
  if (!channel) {
    channel = new MessageChannel();
    channel.port1.onmessage = () => waiting.shift()?.();
  }
  return new Promise((resolve) => {
    waiting.push(resolve);
    channel!.port2.postMessage(0);
  });
}

/** A per-operation allowance, not a limit on document size or total work.
 * Cancellation is observed both before work and after yielding to input. */
export function createReaderTaskBudget(
  signal: AbortSignal,
  allowanceMs = 4,
): () => Promise<void> | undefined {
  let started = performance.now();
  return () => {
    signal.throwIfAborted();
    if (performance.now() - started < allowanceMs) return;
    return yieldReaderTask().then(() => {
      signal.throwIfAborted();
      started = performance.now();
    });
  };
}
