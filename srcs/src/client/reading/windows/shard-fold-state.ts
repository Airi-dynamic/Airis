/** The reader and inert mirrors share fold state without mounting a shard. */
const states = new WeakMap<HTMLElement, boolean[]>();
export function rememberShardFolds(root: HTMLElement): void {
  const nodes = root.querySelectorAll("details");
  if (nodes.length)
    states.set(
      root,
      [...nodes].map((node) => node.open),
    );
  else states.delete(root);
}
export function forgetShardFolds(root: HTMLElement): void {
  states.delete(root);
}
export function copyShardFolds(source: HTMLElement, target: HTMLElement = source): void {
  const saved = target === source ? states.get(source) : shardFoldSource(source);
  if (!saved) return;
  const nodes = target.querySelectorAll("details");
  if (nodes.length === saved.length)
    nodes.forEach((node, i) => {
      node.open = saved[i];
    });
}

/** Parsing or restoring `open` in a mounted shard queues a native toggle task
 * although no fold changed. Listeners that re-measure the reader on folds skip
 * that first toggle when it only repeats the state the shard mounted with. */
const mounted = new WeakMap<HTMLDetailsElement, boolean>(),
  settled = new WeakSet<Event>();
let mountedListener = false;
export function settleShardFolds(root: HTMLElement): void {
  for (const node of root.querySelectorAll("details")) mounted.set(node, node.open);
  if (mountedListener) return;
  mountedListener = true;
  // Window capture runs before every document and content listener; the
  // native toggle task is queued, so the first mount registers in time.
  addEventListener(
    "toggle",
    (event) => {
      const node = event.target;
      if (!(node instanceof HTMLDetailsElement) || !mounted.has(node)) return;
      if (mounted.get(node) === node.open) settled.add(event);
      mounted.delete(node);
    },
    { capture: true },
  );
}
export function isMountedFoldToggle(event: Event): boolean {
  return settled.has(event);
}

/** Exact source consumed when copying folds into an independent mirror. */
export function shardFoldSource(source: HTMLElement): boolean[] | undefined {
  const mounted = source.querySelectorAll("details");
  return mounted.length ? [...mounted].map((node) => node.open) : states.get(source)?.slice();
}
