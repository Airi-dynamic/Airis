import { randomUUID } from "../../../shared/random-uuid.mjs";
import type { LogicalDocument } from "../logical-document";
import { LogicalStateStore } from "./logical-state-store";

export type NativeFold = { hidden: boolean; open?: boolean };
type NativeState = {
  read(keys: string[], signal: AbortSignal): Promise<Map<string, unknown>>;
  edit(key: string, value: unknown): Promise<void>;
  capture(controls: HTMLElement[]): Promise<void>;
};
type Demand = { root: string; state?: NativeState };
const EVENT = "airi:logical-native-state";
export const nativeFoldSelector = "details,[data-section-body],[data-context-body],[data-search-folded]";

/** Compatibility shells use the same paged state store as the logical reader.
 * One tab owns a private head. Separately delivered programs ask the current
 * owner for a snapshot rather than retaining a second table of every owner.
 * The full logical reader takes over this role when its article is enabled. */
export function logicalNativeState(source: LogicalDocument): NativeState {
  const demand: Demand = { root: source.manifest.root };
  dispatchEvent(new CustomEvent(EVENT, { detail: demand }));
  if (demand.state) return demand.state;
  const lifetime = new AbortController(),
    store = new LogicalStateStore(
      `native-reading:${location.pathname}:${source.manifest.root}:${randomUUID()}`,
    );
  let writes: Promise<void> = Promise.resolve();
  const state: NativeState = {
    async read(keys, signal) {
      await writes;
      signal.throwIfAborted();
      const snapshot = await store.reference(signal);
      return store.read(keys, signal, snapshot);
    },
    edit(key, value) {
      const job = writes.then(async () => {
        await store.edit(key, value, lifetime.signal);
      });
      writes = job.catch((error) => {
        if (!lifetime.signal.aborted)
          dispatchEvent(new CustomEvent("airi:reading-state-error", { detail: error }));
      });
      return job;
    },
    capture(controls) {
      const changes: [string, NativeFold][] = controls.flatMap((node) =>
        node.dataset.logicalNode && node.matches(nativeFoldSelector)
          ? [
              [
                node.dataset.logicalNode,
                {
                  hidden: node.hidden,
                  ...(node instanceof HTMLDetailsElement ? { open: node.open } : {}),
                },
              ] as [string, NativeFold],
            ]
          : [],
      );
      if (!changes.length) return writes;
      const job = writes.then(async () => {
        const draft = await store.prepare(changes, lifetime.signal);
        await draft.commit(lifetime.signal);
      });
      writes = job.catch((error) => {
        if (!lifetime.signal.aborted)
          dispatchEvent(new CustomEvent("airi:reading-state-error", { detail: error }));
      });
      return job;
    },
  };
  const observer = new MutationObserver((records) => {
    const controls = new Set<HTMLElement>();
    for (const record of records)
      if (
        record.target instanceof HTMLElement &&
        record.target.dataset.logicalNode &&
        !record.target.closest("[data-reading-render-sandbox],[data-minimap-root]")
      )
        controls.add(record.target);
    void state.capture([...controls]).catch(() => {});
  });
  observer.observe(document.documentElement, {
    subtree: true,
    attributes: true,
    attributeFilter: ["open", "hidden"],
  });
  lifetime.signal.addEventListener("abort", () => observer.disconnect(), { once: true });
  addEventListener(
    EVENT,
    (event) => {
      const next = (event as CustomEvent<Demand>).detail;
      if (next.root !== source.manifest.root) lifetime.abort();
      else next.state = state;
    },
    { signal: lifetime.signal },
  );
  addEventListener(
    "pagehide",
    (event) => {
      if (!(event as PageTransitionEvent).persisted) lifetime.abort();
    },
    { signal: lifetime.signal },
  );
  return state;
}
