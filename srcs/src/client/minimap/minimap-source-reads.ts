import type { LiveProvider, Row } from "./minimap-runtime-contract";

type SourceRead = {
  provider: LiveProvider;
  root: HTMLElement;
  revision?: number;
  controller: AbortController;
  ready?: boolean;
  settled: Promise<void>;
};
type SourceDemand = {
  provider: LiveProvider;
  candidates: Map<string, { index: number; row: Row; revision?: number }>;
  capacity: number;
  needed: (row: Row) => boolean;
  signal: AbortSignal;
};

/** The visible source band owns immutable reads across native layout batches. */
export function createMinimapSourceReads(lifetime: AbortSignal) {
  const reads = new Map<string, SourceRead>();
  let demand: SourceDemand | undefined;
  function release(id: string) {
    demand?.candidates.delete(id);
    const read = reads.get(id);
    if (!read) return;
    reads.delete(id);
    if (read.ready === undefined) read.controller.abort();
  }
  function fill() {
    const current = demand;
    if (!current || current.signal.aborted) return;
    const { provider, candidates, needed } = current;
    const prefetch = provider.prefetchSource!;
    let slots = current.capacity;
    for (const read of reads.values()) if (read.ready === undefined) slots--;
    for (const [id, { row, revision }] of candidates) {
      if (slots <= 0) break;
      if (reads.has(id) || !needed(row)) continue;
      const controller = new AbortController();
      const source = AbortSignal.any([lifetime, controller.signal]);
      const settle = (ready: boolean) => {
        read.ready = ready;
        // The source lane can refill during preparation of earlier pixels.
        if (ready && reads.get(id) === read) fill();
      };
      const read: SourceRead = {
        provider,
        root: row.root,
        revision,
        controller,
        settled: prefetch.call(provider, row, source).then(
          () => settle(true),
          () => settle(false),
        ),
      };
      reads.set(id, read);
      slots--;
    }
  }

  return {
    release,
    clear() {
      demand = undefined;
      for (const id of reads.keys()) release(id);
    },
    retryFailures() {
      // A new visible batch can be the reader's explicit network retry.
      for (const [id, read] of reads) if (read.ready === false) reads.delete(id);
    },
    retain(provider: LiveProvider, band: ReadonlySet<string>) {
      if (demand?.provider !== provider) demand = undefined;
      for (const [id, { row, revision }] of demand?.candidates ?? []) {
        if (
          !band.has(id) ||
          (provider.row && provider.row(id)?.root !== row.root) ||
          provider.rowRevision?.(id) !== revision
        )
          demand?.candidates.delete(id);
      }
      for (const [id, read] of reads)
        if (
          !band.has(id) ||
          read.provider !== provider ||
          (provider.row && provider.row(id)?.root !== read.root) ||
          provider.rowRevision?.(id) !== read.revision
        )
          release(id);
    },
    async next(
      rows: Row[],
      index: number,
      provider: LiveProvider,
      needed: (row: Row) => boolean,
      signal: AbortSignal,
      hasVisiblePixels: boolean,
    ) {
      if (!provider.prefetchSource) return index;
      signal.throwIfAborted();
      // Keep the first-pixel queue narrow. Once there is a visible mirror,
      // keep more of the remaining source reads moving between layouts.
      const capacity = hasVisiblePixels ? 6 : 4;
      const lookahead = hasVisiblePixels ? capacity * 2 : capacity;
      const candidates: SourceDemand["candidates"] = new Map();
      for (let at = index; at < Math.min(rows.length, index + lookahead); at++) {
        const row = rows[at];
        if (!needed(row)) continue;
        const revision = provider.rowRevision?.(row.id);
        const read = reads.get(row.id);
        if (read && (read.provider !== provider || read.root !== row.root || read.revision !== revision))
          release(row.id);
        candidates.set(row.id, { index: at, row, revision });
      }
      demand = { provider, candidates, capacity, needed, signal };
      fill();

      let stopWaiting!: () => void;
      const interrupted = new Promise<void>((resolve) => {
        stopWaiting = resolve;
      });
      signal.addEventListener("abort", stopWaiting, { once: true });
      try {
        for (;;) {
          signal.throwIfAborted();
          const pending: Promise<void>[] = [];
          for (const [id, candidate] of candidates) {
            const read = reads.get(id);
            if (read?.ready === true) return candidate.index;
            if (read && read.ready === undefined) pending.push(read.settled);
          }
          // Advisory failures leave the visible consumer free to retry.
          if (!pending.length) return index;
          await Promise.race([interrupted, ...pending]);
        }
      } finally {
        signal.removeEventListener("abort", stopWaiting);
      }
    },
  };
}
