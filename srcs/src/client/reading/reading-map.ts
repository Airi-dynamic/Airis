import { notifyReaderLayout } from "./layout/reader-geometry";
import { logicalReadingMap } from "../logical/map/logical-reading-map";
import { loadMinimapRuntime } from "../minimap/minimap-runtime-loader";
import { focusedContextOutline, subscribeReadingSurface } from "../reader/reader-surface";

const lifetimes = new WeakMap<
  HTMLElement,
  { controller: AbortController; document: boolean; article: HTMLElement | null }
>();
const pageLifetime = new AbortController();
addEventListener("pagehide", (event) => {
  if (!event.persisted) pageLifetime.abort();
});

/** The document and both sidebars share one host and one presentation clock.
 * Compiler patches update the live provider's topology; they must not destroy
 * the current pointer gesture or replace the host while the reader is using it. */
export async function initReadingMap(
  contentWrap: HTMLElement,
  readingPending?: () => boolean,
): Promise<void> {
  if (document.documentElement.dataset.readingMapDisabled === "1") {
    const host = document.getElementById("reading-map");
    if (host) {
      host.hidden = true;
      host.style.display = "none";
    }
    return;
  }
  // Initial native metadata/templates are an optional streaming tail. Only
  // this presentation adapter waits for them; basic reading already runs.
  if (document.readyState === "loading")
    await new Promise<void>((resolve) =>
      document.addEventListener("DOMContentLoaded", () => resolve(), { once: true }),
    );
  const host = document.getElementById("reading-map");
  if (!host?.querySelector("canvas")) return;
  if (pageLifetime.signal.aborted) return;
  const article = contentWrap.querySelector<HTMLElement>(":scope > article.content:not([hidden])");
  const resident = article?.hasAttribute("data-blog-view");
  const demand = document.getElementById("reading-native-demand");
  const documentAvailable =
    !!resident ||
    !!logicalReadingMap() ||
    !demand ||
    JSON.parse(demand.textContent!).loader === false ||
    !!document.getElementById("reading-live-layout");
  const existing = lifetimes.get(host);
  if (existing) {
    if (existing.article === article) {
      if (existing.document || !documentAvailable || host.hasAttribute("data-minimap-gesture")) return;
    }
    existing.controller.abort();
  }
  const lifetime = new AbortController();
  lifetimes.set(host, { controller: lifetime, document: documentAvailable, article });
  let started = false;
  const start = () => {
    if (started || lifetime.signal.aborted) return;
    started = true;
    void (async () => {
      try {
        const initialize = await loadMinimapRuntime(lifetime.signal);
        const { createMinimapHost } = await import("../minimap/minimap-live");
        if (!lifetime.signal.aborted)
          initialize(host, lifetime.signal, createMinimapHost(readingPending, article), documentAvailable);
      } catch (error) {
        started = false;
        if (!lifetime.signal.aborted) console.error("地图运行时未完成", error);
      }
    })();
  };
  const adopt = () => void initReadingMap(contentWrap, readingPending);
  addEventListener("airi:reader-resident-document", adopt, { signal: lifetime.signal });
  // Live sidebar rows do not depend on a published document atlas. Keep them
  // usable even if that optional resource is absent, without starting the
  // document fallback or its geometry observers.
  if (!documentAvailable) {
    addEventListener("airi:native-minimap-ready", adopt, { signal: lifetime.signal });
    // The first atlas can arrive while a sidebar map is being dragged. Its
    // current provider keeps that gesture; adoption resumes on release.
    addEventListener(
      "airi:minimap-gesture",
      (event) => {
        if (!(event as CustomEvent).detail.active) queueMicrotask(adopt);
      },
      { signal: lifetime.signal },
    );
    const sync = () => {
      const open =
        !!document.getElementById("app")?.classList.contains("right-overlay-open") ||
        !!document.querySelector("#pane-left[data-bookmarks-open]:not(.collapsed)") ||
        !!focusedContextOutline();
      if (host.hidden === !open && host.style.display === (open ? "" : "none")) {
        if (open) start();
        return;
      }
      host.hidden = !open;
      host.style.display = open ? "" : "none";
      host.dataset.mapState = open ? "ready" : "unavailable";
      if (open) start();
      notifyReaderLayout("map-bounds");
    };
    addEventListener("airi:right-visibility", sync, { signal: lifetime.signal });
    // The sidebar consumes the same event to install its upper surface.
    addEventListener("airi:bookmarks-visibility", () => queueMicrotask(sync), { signal: lifetime.signal });
    addEventListener(
      "airi:sidebar-layout",
      (event) => {
        if ((event as CustomEvent).detail?.surface === "context") sync();
      },
      { signal: lifetime.signal },
    );
    subscribeReadingSurface(sync, lifetime.signal);
  } else {
    host.hidden = false;
    host.style.display = "";
    start();
  }
  addEventListener(
    "pagehide",
    (event) => {
      if (!event.persisted) lifetime.abort();
    },
    { signal: lifetime.signal },
  );
  lifetime.signal.addEventListener("abort", () => lifetimes.delete(host), { once: true });
}
