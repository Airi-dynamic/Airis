import { activeReadingSurface } from "../reader/reader-surface";
import { readerCodeExcerpt } from "../code/excerpt-interaction";
import type { createAnnotationView } from "./reticle-annotation";
import { startBracketScan, type LineTracking } from "./bracket-scan";
import { createWordHighlighter } from "./word-highlights";
import { canInspectText } from "./reticle-text";

/** A published target owns at most one source or prose scan. A scanner owns
 * its own DOM and listeners until abort. The shared caption is cleared here. */
export function initReticleInspection(
  article: HTMLElement,
  view: ReturnType<typeof createAnnotationView>,
  tracking: LineTracking,
) {
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const words = createWordHighlighter(view, sync);
  let locked: Element | null = null;
  let searching = false;
  let refreshFrame = 0;
  let tap: { pre: HTMLElement; x: number; y: number } | undefined;
  let current:
    | {
        target: Element;
        controller: AbortController;
        brackets?: ReturnType<typeof startBracketScan>;
      }
    | undefined;

  function clear() {
    cancelAnimationFrame(refreshFrame);
    refreshFrame = 0;
    if (!current) return;
    const { controller } = current;
    current = undefined;
    controller.abort();
    view.setTokenScan(null);
  }

  function refresh() {
    if (!locked || refreshFrame) return;
    // Cancel before the next paint. An outstanding word result or a focus
    // request from this subtree must never reach its successor.
    clear();
    refreshFrame = requestAnimationFrame(() => {
      refreshFrame = 0;
      sync();
    });
  }

  function sync() {
    const target = locked;
    if (!target?.isConnected || searching || document.hidden || activeReadingSurface() !== "document")
      return clear();
    const pre = readerCodeExcerpt(target);
    const allowWords = words.available() && !target.matches("pre");
    if ((!pre && !allowWords) || !canInspectText(target, !!pre)) return clear();
    if (current?.target === target && (current.brackets || allowWords)) return;
    clear();
    const controller = new AbortController();
    current = { target, controller };
    if (pre) {
      current.brackets = startBracketScan(
        pre,
        controller.signal,
        motion,
        (fraction) => view.setTokenScan(fraction < 1 ? "pairing" : "paired", fraction, [], target),
        tracking,
        tap?.pre === pre ? tap : undefined,
      );
      if (current.brackets || !allowWords) return;
    }
    // A shell without inspectable brackets can still contain readable prose.
    void words.start(target, controller.signal, refresh);
  }

  addEventListener("airi:reader-target", (event) => {
    const { target } = (event as CustomEvent<{ target: Element | null }>).detail;
    locked = target && target !== article && article.contains(target) ? target : null;
    sync();
    tap = undefined;
  });
  addEventListener("airi:search-state", (event) => {
    searching = Boolean((event as CustomEvent<{ active: boolean }>).detail.active);
    sync();
  });
  addEventListener(
    "airi:content-evicting",
    (event) => {
      const { root } = (event as CustomEvent<{ root: Element }>).detail;
      if (locked && root.contains(locked)) {
        locked = null;
        clear();
      }
    },
    true,
  );
  for (const type of ["airi:reader-surface", "pageshow"]) addEventListener(type, sync);
  for (const type of ["airi:section-visibility", "airi:context-visibility"]) addEventListener(type, refresh);
  document.addEventListener("visibilitychange", sync);
  article.addEventListener("toggle", refresh, true);
  addEventListener("pagehide", () => {
    clear();
    words.close();
  });
  return {
    prepareTap(target: Element | null, event: MouseEvent) {
      const pre = readerCodeExcerpt(target);
      tap = undefined;
      if (!pre) return;
      const rect = pre.getBoundingClientRect();
      tap = { pre, x: event.clientX - rect.left, y: event.clientY - rect.top };
    },
    focus: (event: MouseEvent) => current?.brackets?.focus(event) ?? false,
  };
}
