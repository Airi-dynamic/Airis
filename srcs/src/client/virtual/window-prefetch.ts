/** Bounded speculative work around the reader's current position. Demand loads
 * remain independent; load owns resource diagnostics and explicit retry. */
export function windowPrefetch(options: {
  size: number;
  radius: number;
  concurrency: number;
  available(index: number): boolean;
  load(index: number, signal: AbortSignal): Promise<unknown>;
  schedule(task: () => void): () => void;
}) {
  for (const [name, value] of Object.entries({
    size: options.size,
    radius: options.radius,
    concurrency: options.concurrency,
  }))
    if (!Number.isSafeInteger(value) || value < (name === "concurrency" ? 1 : 0))
      throw Error("invalid prefetch " + name);
  let focus = 0,
    started = false,
    stopped = false,
    paused = false;
  let cancel: (() => void) | null = null;
  const attempted = new Set<number>();
  const active = new Map<number, AbortController>();
  const cancelLoads = (obsolete: (index: number) => boolean) => {
    for (const [index, controller] of active) {
      if (!obsolete(index)) continue;
      active.delete(index);
      attempted.delete(index);
      controller.abort();
    }
  };
  const queue = () => {
    if (!started || stopped || paused || cancel || active.size >= options.concurrency) return;
    cancel = options.schedule(drain);
  };
  const drain = () => {
    cancel = null;
    if (stopped || paused) return;
    for (let offset = 0; offset <= options.radius * 2 && active.size < options.concurrency; offset++) {
      const step = Math.ceil(offset / 2);
      const index = focus + (offset % 2 === 1 ? step : -step);
      if (index < 0 || index >= options.size || attempted.has(index) || options.available(index)) continue;
      attempted.add(index);
      const controller = new AbortController();
      active.set(index, controller);
      const finish = () => {
        // An aborted slot may already serve a new visit to the same ordinal.
        if (active.get(index) === controller) {
          active.delete(index);
          if (Math.abs(index - focus) > options.radius) attempted.delete(index);
        }
        queue();
      };
      void Promise.resolve()
        .then(() => {
          if (!stopped && !paused && !controller.signal.aborted)
            return options.load(index, controller.signal);
        })
        .then(finish, finish);
    }
    // Exhausting this window is terminal until focus changes. Do not sweep the
    // rest of the document or keep posting empty idle callbacks.
  };
  return {
    focus(index: number) {
      if (!Number.isSafeInteger(index) || index < 0 || index >= options.size) return;
      if (focus === index) return;
      focus = index;
      // Attempts belong to the current speculative window. Retaining every
      // visited ordinal turns a bounded scheduler into an all-document log.
      for (const attemptedIndex of attempted)
        if (Math.abs(attemptedIndex - focus) > options.radius && !active.has(attemptedIndex))
          attempted.delete(attemptedIndex);
      // These few immutable reads already own their preparation. Complete
      // them into the existing bounded cache so a reversal can reuse them;
      // only an explicit pause/stop retires the speculative lifetime.
      queue();
    },
    start() {
      started = true;
      queue();
    },
    pause() {
      paused = true;
      cancel?.();
      cancel = null;
      cancelLoads(() => true);
    },
    resume() {
      paused = false;
      queue();
    },
    stop() {
      stopped = true;
      cancel?.();
      cancel = null;
      cancelLoads(() => true);
    },
  };
}
