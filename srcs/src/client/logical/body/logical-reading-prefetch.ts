import type { LogicalDocument, LogicalLayoutRecord } from "../logical-document";
import { yieldReaderTask } from "../../virtual/cooperative-yield";

/** Immutable reading bytes have their own short frontier. They never own the
 * native preparation lane or retain DOM, geometry or a history of visits. */
export function createLogicalReadingPrefetch(
  source: LogicalDocument,
  signal: AbortSignal,
  allowed: () => boolean,
) {
  const active = new Map<AbortController, ReadonlySet<string>>(),
    attempted = new Set<string>();
  let wanted = new Map<string, LogicalLayoutRecord>(),
    held = true,
    stopped = false,
    scheduled = false;
  const queue = () => {
    if (held || stopped || scheduled || active.size >= 4 || !allowed()) return;
    scheduled = true;
    void yieldReaderTask().then(() => {
      scheduled = false;
      if (held || stopped || !allowed()) return;
      const candidates = [...wanted.values()].filter(
        (row) => !attempted.has(row.key) && ![...active.values()].some((keys) => keys.has(row.key)),
      );
      for (const rows of source.readingUnitBatches(candidates)) {
        if (active.size >= 4) break;
        const keys = new Set(rows.map((row) => row.key));
        for (const key of keys) attempted.add(key);
        const task = new AbortController(),
          lifetime = AbortSignal.any([signal, task.signal]),
          promise = (async () => {
            // The next foreground consumes these same completed native rows.
            // Adjacent units share their delivered leaf's closure preparation;
            // their native mount/retirement identities remain independent.
            // No DOM, layout or hidden component body is prepared here.
            const compiled = await source.prepareReadingUnits(rows, lifetime, source.createReadPaths());
            if (!compiled) await source.prepareMountGroups(rows, lifetime);
          })();
        active.set(task, keys);
        const finish = () => {
          active.delete(task);
          for (const key of keys) {
            if (!wanted.has(key)) attempted.delete(key);
            else if (!task.signal.aborted) attempted.add(key);
          }
          queue();
        };
        // Speculation has no separate failure result. Its real reader still
        // owns the normal authenticated demand read and explicit retry.
        void promise.then(finish, finish);
      }
    });
  };
  const cancelOutside = (keys: { has(key: string): boolean }) => {
    for (const [task, members] of active)
      if (![...members].some((key) => keys.has(key))) {
        for (const key of members) attempted.delete(key);
        task.abort();
      }
  };
  const clear = () => {
    held = true;
    wanted.clear();
    attempted.clear();
    cancelOutside(wanted);
  };
  const stop = () => {
    stopped = true;
    clear();
    signal.removeEventListener("abort", stop);
  };
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  return {
    focus(rows: readonly LogicalLayoutRecord[]) {
      if (stopped) return;
      wanted = new Map(rows.map((row) => [row.key, row]));
      for (const key of attempted) if (!wanted.has(key)) attempted.delete(key);
      cancelOutside(wanted);
      held = false;
      queue();
    },
    hold(rows?: readonly LogicalLayoutRecord[]) {
      held = true;
      // The foreground subscribes directly to the same shared reads. Keep its
      // selected units alive while releasing unrelated speculative consumers.
      if (rows) cancelOutside(new Set([...wanted.keys(), ...rows.map((row) => row.key)]));
    },
    clear,
  };
}
