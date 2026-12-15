/** The compatibility Gantt renderer still needs its complete native component
 * for one interaction. Borrow the existing authenticated shards only for that
 * operation, then release them. A source window may legitimately omit controls
 * while a user is reading a long task list. This is not a paged domain model. */
type Lease = {
  roots: Set<HTMLElement>;
  ready: Promise<void>;
  users: number;
  lifetime: AbortController;
};
const leases = new WeakMap<HTMLElement, Lease>();
const hold = (root: HTMLElement, held: boolean) =>
  root.dispatchEvent(new CustomEvent("airi:content-hold", { bubbles: true, detail: { held } }));

async function prepare(figure: HTMLElement, lease: Lease): Promise<void> {
  const signal = lease.lifetime.signal;
  for (;;) {
    signal.throwIfAborted();
    if (!figure.isConnected) return;
    const ancestor = figure.closest<HTMLElement>("[data-shard]"),
      roots = [...(ancestor ? [ancestor] : []), ...figure.querySelectorAll<HTMLElement>("[data-shard]")];
    for (const root of roots)
      if (!lease.roots.has(root)) {
        lease.roots.add(root);
        hold(root, true);
      }
    const missing = roots.filter((root) => !root.childNodes.length);
    if (!missing.length) return;
    for (let from = 0; from < missing.length; from += 4) {
      const results = await Promise.allSettled(
        missing.slice(from, from + 4).map(async (root) => {
          const jobs: Promise<void>[] = [];
          root.dispatchEvent(
            new CustomEvent("airi:materialize", {
              bubbles: true,
              detail: { pin: true, signal, waitUntil: (job: Promise<void>) => jobs.push(job) },
            }),
          );
          await Promise.all(jobs);
          signal.throwIfAborted();
          if (figure.isConnected && !root.childNodes.length) throw Error("甘特图原文尚未完整准备");
        }),
      );
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
      if (!figure.isConnected) return;
    }
  }
}

export const hasGanttContentLease = (figure: HTMLElement): boolean => leases.has(figure);
/** Retire demand before the owning native subtree is detached. Internal shard
 * updates leave their containing figure's lease alone; whole-figure removal
 * must cancel the same reads that its interactions started. */
export function cancelGanttContent(root: ParentNode): void {
  for (const figure of [
    ...(root instanceof HTMLElement && root.matches("[data-gantt]") ? [root] : []),
    ...root.querySelectorAll<HTMLElement>("[data-gantt]"),
  ])
    leases.get(figure)?.lifetime.abort();
}
export async function withGanttContent(figure: HTMLElement, operation: () => void): Promise<void> {
  let lease = leases.get(figure);
  if (!lease) {
    lease = { roots: new Set(), ready: Promise.resolve(), users: 0, lifetime: new AbortController() };
    leases.set(figure, lease);
    figure.dataset.visualLayoutPending = "true";
    lease.ready = prepare(figure, lease);
    void lease.ready.catch(() => {});
  }
  lease.users++;
  try {
    await lease.ready;
    lease.lifetime.signal.throwIfAborted();
    if (figure.isConnected) operation();
  } finally {
    if (--lease.users === 0) {
      if (leases.get(figure) === lease) leases.delete(figure);
      for (const root of lease.roots) hold(root, false);
      lease.roots.clear();
      delete figure.dataset.visualLayoutPending;
    }
  }
}
