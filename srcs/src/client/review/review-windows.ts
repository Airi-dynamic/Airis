import { activeReadingSurface } from "../reader/reader-surface";
import { configureReaderNavigation } from "../reading/windows/section-folds";
/** Search can materialize an offscreen window synchronously through its owner.
 * Mounting changes representation only, never the immutable search corpus. */
import { virtualEvictionQueue } from "../virtual/virtual-eviction";
import { shardOwns } from "../reading/windows/shard-owners";
import { decodeInlinePayload } from "../../shared/wire/inline-payload.mjs";

export function initReviewWindows(): void {
  const pinned = new WeakMap<HTMLElement, number>();
  const heights = new WeakMap<HTMLElement, number>();
  const offscreen = new WeakSet<HTMLElement>();
  const pending = new Set<HTMLElement>();
  const eviction = virtualEvictionQueue({
    eligible: (root) => activeReadingSurface() === "document" && offscreen.has(root),
    pinnedUntil: (root) => pinned.get(root) ?? 0,
    evict: (roots) => {
      for (const root of roots) {
        root.style.minHeight = `${heights.get(root) ?? 0}px`;
        root.dispatchEvent(new CustomEvent("airi:review-window-evicting", { bubbles: true }));
        root.replaceChildren();
        root.dispatchEvent(new CustomEvent("airi:review-window-evicted", { bubbles: true }));
      }
    },
  });
  let frame = 0;
  const drain = () => {
    frame = 0;
    if (activeReadingSurface() !== "document") return;
    for (const root of pending) {
      pending.delete(root);
      if (!root.isConnected || root.childNodes.length || root.closest("[hidden]")) continue;
      root.dispatchEvent(new Event("airi:materialize"));
      // One bounded source window per frame leaves room for style/layout and
      // search deliveries. Explicit search/anchor materialization stays sync.
      break;
    }
    if (pending.size) frame = requestAnimationFrame(drain);
  };
  const observer = new IntersectionObserver(
    (entries) => {
      if (activeReadingSurface() !== "document") return;
      const mounts: HTMLElement[] = [];
      for (const entry of entries) {
        const root = entry.target as HTMLElement;
        // IntersectionObserver already measured this geometry. Reading a live
        // rectangle after mounting another window forces synchronous layout of
        // thousands of syntax-token elements and blocks an in-flight search.
        if (entry.boundingClientRect.height > 0) heights.set(root, entry.boundingClientRect.height);
        if (entry.isIntersecting) {
          offscreen.delete(root);
          eviction.forget(root);
          mounts.push(root);
        } else {
          offscreen.add(root);
          pending.delete(root);
          if (root.childNodes.length) eviction.request(root);
        }
      }
      // Remove offscreen rows before allocating incoming ones. A hidden ancestor
      // reports height zero: keep the last nonzero height (or the SSR estimate)
      // so reopening it cannot collapse the virtual window to an empty point.
      eviction.flush();
      for (const root of mounts) if (!root.childNodes.length) pending.add(root);
      if (pending.size && !frame) frame = requestAnimationFrame(drain);
    },
    { rootMargin: "900px 0px" },
  );
  for (const root of document.querySelectorAll<HTMLElement>(".rd-window[data-search-window]")) {
    const payload = root.nextElementSibling;
    heights.set(root, Number.parseFloat(root.style.minHeight) || 0);
    if (payload?.getAttribute("data-window-content") !== root.id)
      throw new Error(`审查窗口载荷缺失或不匹配：${root.id}`);
    root.addEventListener("airi:materialize", (event) => {
      if ((event as CustomEvent).detail?.pin) pinned.set(root, performance.now() + 5000);
      if (offscreen.has(root)) eviction.request(root);
      if (root.childNodes.length || payload?.getAttribute("data-window-content") !== root.id) return;
      root.innerHTML = decodeInlinePayload(JSON.parse(payload.textContent ?? '""'));
      root.style.minHeight = "0";
      root.dispatchEvent(new CustomEvent("airi:review-window-materialized", { bubbles: true }));
    });
    observer.observe(root);
  }
  const revealOwner = async (id: string) => {
    if (document.getElementById(id)) return document.getElementById(id);
    for (const root of document.querySelectorAll<HTMLElement>(".rd-window[data-search-window]"))
      if (shardOwns(root, id))
        root.dispatchEvent(new CustomEvent("airi:materialize", { detail: { pin: true } }));
    return document.getElementById(id);
  };
  configureReaderNavigation({ revealWindow: revealOwner });
  const hashTarget = () => {
    let id: string;
    try {
      id = decodeURIComponent(location.hash.slice(1));
    } catch {
      return;
    }
    if (!id || document.getElementById(id)) return;
    void revealOwner(id);
  };
  hashTarget();
  addEventListener("airi:reader-surface", () => {
    if (activeReadingSurface() === "document" && pending.size && !frame) frame = requestAnimationFrame(drain);
  });
  addEventListener(
    "pagehide",
    (event) => {
      if (event.persisted) return;
      observer.disconnect();
      cancelAnimationFrame(frame);
      frame = 0;
      pending.clear();
    },
    {},
  );
}
