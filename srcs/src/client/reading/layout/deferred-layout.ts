/**
 * Viewport-prioritized layout for large, server-rendered documents.
 *
 * The HTML remains complete and searchable.  Only client-only geometry (canvas,
 * SVG routes and font-dependent column widths) is deferred until a block is
 * close to the viewport.  `data-visual-layout-deferred` is also the shared
 * contract used by app.ts when it verifies the atomic first visual commit.
 */

import { PUBLIC_CONFIG } from "../../../shared/public-config";
import { containingLayoutOwner } from "./layout-participants";
export const VISUAL_LAYOUT_DEFERRED = "visualLayoutDeferred";
const activations = new WeakMap<HTMLElement, Set<() => Promise<void>>>();
const pendingOwners = new WeakMap<HTMLElement, number>();
/** A component can keep its own visibility observer after a shared batch has
 * finished. Register that real owner so batch cleanup cannot clear its state. */
export function registerDeferredVisualLayout(element: HTMLElement, activate: () => Promise<void>) {
  let owners = activations.get(element);
  if (!owners) activations.set(element, (owners = new Set()));
  owners.add(activate);
  element.dataset[VISUAL_LAYOUT_DEFERRED] = "true";
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    owners.delete(activate);
    if (!owners.size) {
      activations.delete(element);
      if (!pendingOwners.get(element)) delete element.dataset[VISUAL_LAYOUT_DEFERRED];
    }
  };
}
/** Navigation prepares a bounded destination before changing scroll position.
 * Each layout owner joins once, including owners sharing the same block. */
export async function activateDeferredVisualLayouts(root: HTMLElement): Promise<void> {
  const containing = containingLayoutOwner(root);
  const nodes = [
    ...(containing ? [containing] : []),
    root,
    ...root.querySelectorAll<HTMLElement>("[data-visual-layout-deferred],[data-visual-layout-pending]"),
  ];
  const jobs = new Set(nodes.flatMap((node) => [...(activations.get(node) ?? [])]));
  await Promise.all([...jobs].map((activate) => activate()));
}

const layoutMargin = (): number =>
  Math.max(
    PUBLIC_CONFIG.reader.layout.deferredMarginPx,
    Math.round(innerHeight * PUBLIC_CONFIG.reader.layout.deferredMarginRatio),
  );

export function partitionVisualLayouts<T>(
  items: T[],
  elementOf: (item: T) => HTMLElement,
): { initial: T[]; deferred: T[] } {
  if (typeof IntersectionObserver === "undefined") return { initial: items, deferred: [] };
  const margin = layoutMargin();
  const initial: T[] = [];
  const deferred: T[] = [];
  // A static preview captures one immutable fold state. Hidden descendants
  // retain their authored DOM/CSS, but cannot contribute rendered graph work.
  const staticCapture = !!(window as any).__airiReadingStaticCapture;
  const hiddenInCapture = (element: HTMLElement) => {
    if (!staticCapture) return false;
    for (let parent: HTMLElement | null = element; parent; parent = parent.parentElement) {
      if (parent.tagName === "DETAILS" && !(parent as HTMLDetailsElement).open) {
        const summary = parent.querySelector(":scope > summary");
        if (parent !== element && !summary?.contains(element)) return true;
      }
    }
    return element.getClientRects().length === 0;
  };
  const measured = items
    .filter((item) => {
      const element = elementOf(item);
      if (!hiddenInCapture(element)) return true;
      element.dataset[VISUAL_LAYOUT_DEFERRED] = "true";
      return false;
    })
    .map((item) => {
      const element = elementOf(item),
        rect = element.getBoundingClientRect();
      return {
        item,
        element,
        nearViewport:
          !!element.closest("[data-reading-render-sandbox]") ||
          (rect.bottom >= -margin && rect.top <= innerHeight + margin),
      };
    });
  for (const { item, element, nearViewport } of measured) {
    if (nearViewport) {
      delete element.dataset[VISUAL_LAYOUT_DEFERRED];
      initial.push(item);
    } else {
      element.dataset[VISUAL_LAYOUT_DEFERRED] = "true";
      deferred.push(item);
    }
  }
  return { initial, deferred };
}

/** Observe deferred entries and run one coalesced batch when they approach view. */
export function observeDeferredVisualLayouts<T>(
  items: T[],
  elementOf: (item: T) => HTMLElement,
  runBatch: (items: T[]) => void | Promise<void>,
  signal?: AbortSignal,
): IntersectionObserver | null {
  signal?.throwIfAborted();
  if (!items.length || typeof IntersectionObserver === "undefined") return null;
  const byElement = new Map(items.map((item) => [elementOf(item), item]));
  const lifetime = new AbortController();
  let queue = Promise.resolve();
  /* 每批之间让出一帧。IntersectionObserver 的回调投递绑在渲染时机上，隐藏的标签页
     不渲染，于是整段隐藏期间该投递的 entries 会在恢复瞬间成批交回来，每批都接在
     这条串行链上。链本身从不让帧，runBatch 又是真实的图形布局（canvas / SVG 路由 /
     依赖字体的列宽），几十批连着跑完就是读者说的「时长不确定的严重卡顿」。
     让一帧的代价是远处的块晚一两帧成形，读者看不出来；不让的代价是整段卡死。 */
  const breathe = () =>
    new Promise<void>((resolve) => {
      if (document.visibilityState === "hidden") {
        setTimeout(resolve, 0);
        return;
      }
      requestAnimationFrame(() => resolve());
    });
  const registered = new Map<HTMLElement, () => Promise<void>>();
  const pending = new Map<HTMLElement, Promise<void>>();
  const forget = (element: HTMLElement) => {
    const activate = registered.get(element);
    if (!activate) return;
    const owners = activations.get(element);
    owners?.delete(activate);
    if (!owners?.size) activations.delete(element);
    registered.delete(element);
  };
  const enqueue = (elements: HTMLElement[], immediate = false): Promise<void> => {
    const joined = new Set(
      elements.flatMap((element) => (pending.has(element) ? [pending.get(element)!] : [])),
    );
    const ready = elements.flatMap((element) => {
      const item = byElement.get(element);
      if (item === undefined) return [];
      observer.unobserve(element);
      byElement.delete(element);
      // An observer taking ownership does not mean layout has completed.
      // Navigation arriving in the meantime must join this same preparation.
      pendingOwners.set(element, (pendingOwners.get(element) ?? 0) + 1);
      element.dataset.visualLayoutPending = "true";
      return [{ item, element }];
    });
    if (!ready.length) return Promise.all([...joined]).then(() => {});
    queue = queue
      .then(() => (immediate ? undefined : breathe()))
      .then(() => {
        signal?.throwIfAborted();
        return runBatch(ready.filter(({ element }) => element.isConnected).map(({ item }) => item));
      })
      .catch((error) => {
        if (signal?.aborted) return;
        for (const { element } of ready) {
          element.dataset.visualLayoutFailed = "true";
          element.classList.add("has-runtime-error");
        }
        console.error("[deferred visual layout]", error);
        throw error;
      })
      .finally(() => {
        for (const { element } of ready) {
          pending.delete(element);
          forget(element);
          if (!activations.get(element)?.size) delete element.dataset[VISUAL_LAYOUT_DEFERRED];
          const count = (pendingOwners.get(element) ?? 1) - 1;
          if (count) pendingOwners.set(element, count);
          else {
            pendingOwners.delete(element);
            delete element.dataset.visualLayoutPending;
          }
        }
        if (!byElement.size && !pending.size) {
          observer.disconnect();
          lifetime.abort();
        }
        dispatchEvent(new Event("airi:visual-layout-commit"));
      });
    // Observer-driven work has no caller to handle a rejection. Keep failures
    // visible to explicit preparation through the original returned promise.
    const result = queue;
    for (const { element } of ready) pending.set(element, result);
    if (!byElement.size) observer.disconnect();
    queue = queue.catch(() => {});
    return Promise.all([...joined, result]).then(() => {});
  };
  const observer = new IntersectionObserver(
    (entries) => {
      void enqueue(
        entries.filter((entry) => entry.isIntersecting).map((entry) => entry.target as HTMLElement),
      ).catch(() => {});
    },
    { rootMargin: `${layoutMargin()}px 0px` },
  );
  for (const element of byElement.keys()) {
    const activate = () => enqueue([element], true);
    registered.set(element, activate);
    let owners = activations.get(element);
    if (!owners) activations.set(element, (owners = new Set()));
    owners.add(activate);
  }
  byElement.forEach((_, element) => observer.observe(element));
  signal?.addEventListener(
    "abort",
    () => {
      observer.disconnect();
      for (const element of byElement.keys()) {
        forget(element);
        if (!activations.get(element)?.size) delete element.dataset[VISUAL_LAYOUT_DEFERRED];
      }
      byElement.clear();
      for (const element of pending.keys()) forget(element);
      lifetime.abort();
    },
    { once: true, signal: lifetime.signal },
  );
  document.addEventListener(
    "airi:content-evicting",
    (event) => {
      const root = (event as CustomEvent<{ root?: HTMLElement }>).detail?.root;
      if (!root) return;
      for (const element of byElement.keys())
        if (root.contains(element)) {
          observer.unobserve(element);
          byElement.delete(element);
          forget(element);
          delete element.dataset[VISUAL_LAYOUT_DEFERRED];
        }
      for (const element of pending.keys()) if (root.contains(element)) forget(element);
      if (!byElement.size && !pending.size) {
        observer.disconnect();
        lifetime.abort();
      }
    },
    { capture: true, signal: lifetime.signal },
  );
  addEventListener(
    "pagehide",
    (event) => {
      if (event.persisted) return;
      observer.disconnect();
      for (const element of byElement.keys()) forget(element);
      for (const element of pending.keys()) forget(element);
      byElement.clear();
      lifetime.abort();
    },
    { signal: lifetime.signal },
  );
  return observer;
}
