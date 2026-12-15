import { readerGeometry } from "../reading/layout/reader-geometry.ts";
import { cancelReaderNavigation, navigateToReadingTarget } from "../reading/windows/section-folds.ts";
import { createReaderFoldWorkspace, type ReaderFoldWorkspace } from "./reader-fold-workspace.ts";
import { documentScrollPosition, scrollDocumentTo } from "../reading/document-scroll";
import { captureReadingAnchor } from "../reading/reading-anchor";
import { activeReadingSurface } from "./reader-surface";
import type { LogicalReadingPoint } from "../reading/windows/reading-point";
import {
  captureLogicalSelection,
  restoreLogicalSelection,
  type LogicalSelectionSnapshot,
} from "../logical/state/logical-selection-owner";

const namespace = "airiReaderEntry";
const routeNamespace = "airiReaderRoute";
const prefix = "airi-reader-workspace-v1:";
let routeRevision = 0;
export type ReaderPosition = { point: LogicalReadingPoint; fraction: number; screenOffset: number };
export type ReaderLocation = {
  anchor: string;
  ancestors?: string[];
  offset: number;
  reading?: ReaderPosition;
  scroll: number;
};
type Snapshot = ReaderLocation & {
  version: 1;
  page: string;
  shard?: { id: string; digest: string };
  route?: string;
  sidebar?: unknown;
  source?: unknown;
  folds?: unknown;
  search?: unknown;
  globalSearch?: unknown;
  focus?: string;
  selection?: TextSelection;
};

function captureDocumentLocation(fallback = ""): ReaderLocation {
  const geometry = readerGeometry();
  const x = (geometry.content.left + geometry.content.right) / 2;
  let y = geometry.top + 24,
    element = document.elementFromPoint(x, y);
  for (;;) {
    const toolbar = element?.closest<HTMLElement>(".ctx-toolbar,.reader-block-toggle");
    if (!toolbar) break;
    const next = toolbar.getBoundingClientRect().bottom + 14;
    if (next <= y || next >= innerHeight) break;
    y = next;
    element = document.elementFromPoint(x, y);
  }
  const content = document.getElementById("content-wrap");
  let reading = content && captureReadingAnchor(content, x, y);
  if (content && !reading?.point) {
    const line =
      Number.parseFloat(getComputedStyle(content.querySelector(".content") ?? content).lineHeight) || 24;
    // The reading line can fall in a paragraph margin. Probe only the two
    // neighboring lines, never retain a container-wide pixel fraction.
    for (const next of [y + line, y - line]) {
      if (next < geometry.top || next >= innerHeight) continue;
      const candidate = captureReadingAnchor(content, x, next);
      if (candidate.point) {
        reading = candidate;
        break;
      }
    }
  }
  const heading = element?.closest<HTMLElement>("[data-section-head]")?.dataset.sectionHead;
  const owner = element?.closest<HTMLElement>(".content [id]");
  // A remounted reading window can leave its title observer at an earlier
  // heading while the active viewport has no text under the sample point.
  // Preserve the driver's logical scroll coordinate in that case.
  const logicalWindow = content?.querySelector("article[data-logical-window]");
  const anchor = heading || reading?.point?.owner || owner?.id || (logicalWindow ? "" : fallback);
  const target = document.getElementById(anchor);
  const ancestors: string[] = [];
  for (
    let section = target?.closest("[data-reader-section]") ?? null;
    section;
    section = section.parentElement?.closest("[data-reader-section]") ?? null
  ) {
    const heading = section.querySelector<HTMLElement>(
      ":scope > .section-head[id],:scope > .section-head [id]",
    );
    if (heading?.id && heading.id !== anchor) ancestors.push(heading.id);
  }
  return {
    anchor,
    offset: target ? geometry.top + 12 - target.getBoundingClientRect().top : 0,
    ...(reading?.point
      ? {
          reading: {
            point: reading.point,
            fraction: reading.fraction ?? 0,
            screenOffset: reading.screenY - geometry.top,
          },
        }
      : {}),
    scroll: documentScrollPosition(),
    ancestors,
  };
}

/** Bookmarks and browser history restore the same authored reading identity. */
export function captureReaderLocation(): ReaderLocation {
  const workspace = (window as Window & { __airiWorkspace?: { captureLocation(): ReaderLocation } })
    .__airiWorkspace;
  return workspace?.captureLocation() ?? captureDocumentLocation();
}

export async function restoreReaderLocation(
  value: ReaderLocation,
  signal: AbortSignal,
  placed = false,
): Promise<HTMLElement | null> {
  if (signal.aborted) return null;
  if (value.anchor) {
    if (!placed)
      await navigateToReadingTarget(value.reading?.point.owner ?? value.anchor, {
        intent: "restore",
        offset: value.reading ? undefined : value.offset,
        reading: value.reading,
        signal,
      });
    if (signal.aborted) return null;
    const anchor = document.getElementById(value.anchor);
    if (anchor) return document.getElementById(value.reading?.point.owner ?? value.anchor) ?? anchor;
    const ancestor = value.ancestors?.find((id) => {
      const node = document.getElementById(id);
      return node && !node.closest("[hidden]") && node.getClientRects().length;
    });
    if (ancestor) {
      await navigateToReadingTarget(ancestor, { signal, intent: "restore" });
      return signal.aborted ? null : document.getElementById(ancestor);
    }
  }
  if (documentScrollPosition() !== (value.scroll || 0)) scrollDocumentTo(value.scroll || 0);
  return null;
}
export const readerWorkspacePage = (pathname = location.pathname) =>
  location.origin +
  (document.querySelector('meta[name="compiler-dev-generation"]')
    ? pathname.replace(/^\/__compiler\/(?:g|d|s)\/[a-f0-9]{64}\//u, "/")
    : pathname);
const page = readerWorkspacePage;
const route = () => location.search + location.hash;
const read = (key: string) => {
  try {
    return JSON.parse(sessionStorage.getItem(prefix + key) ?? "null");
  } catch {
    return null;
  }
};
const write = (key: string, value: unknown) => {
  try {
    sessionStorage.setItem(prefix + key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
};
const newEntry = () =>
  [...crypto.getRandomValues(new Uint8Array(16))]
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("");
export function readerHistoryEntryId(): string | undefined {
  const id = history.state?.[namespace];
  return typeof id === "string" ? id : undefined;
}
/** Native fragment navigation can have no state, or inherit another entry's
 * state. Bind it to this route before a delayed save can overwrite the entry
 * that the user just left. Browser Back/Forward keeps its existing identity. */
function bindReaderHistoryRoute(): void {
  // A physical scroll offset belongs to one bounded band. Browser history
  // cannot restore it after that band has been rebased; the workspace restores
  // the logical text point and component state instead.
  history.scrollRestoration = "manual";
  const id = readerHistoryEntryId(),
    value = id && read(id),
    stateRoute = history.state?.[routeNamespace],
    previousRoute =
      typeof stateRoute === "string" ? stateRoute : value?.page === page() ? value.route : undefined,
    changed = !id || (previousRoute !== undefined && previousRoute !== route());
  if (changed || stateRoute !== route()) {
    history.replaceState(
      {
        ...history.state,
        [namespace]: changed ? newEntry() : id,
        [routeNamespace]: route(),
        ...(changed ? { airiReflectedLocation: undefined } : {}),
      },
      "",
    );
    routeRevision++;
  }
}
export function readerHistory(mode: "push" | "replace", url: string, reflected = false) {
  (window as any).__airiWorkspace?.save();
  const existing = readerHistoryEntryId();
  const id = mode === "replace" && existing ? existing : newEntry();
  const destination = new URL(url, location.href);
  history[mode === "push" ? "pushState" : "replaceState"](
    {
      ...history.state,
      [namespace]: id,
      [routeNamespace]: destination.search + destination.hash,
      airiReflectedLocation: reflected ? destination.search + destination.hash : undefined,
    },
    "",
    url,
  );
  routeRevision++;
  dispatchEvent(new Event("airi:reader-route-committed"));
}
export function documentHash(hash = location.hash) {
  try {
    return decodeURIComponent(hash.split("&airi-source=")[0].slice(1));
  } catch {
    return "";
  }
}
export function initialWorkspace(): Snapshot | null {
  if (typeof history.state?.[routeNamespace] === "string" && history.state[routeNamespace] !== route())
    return null;
  const id = readerHistoryEntryId();
  const existing = id && read(id);
  if (existing?.version === 1 && existing.page === page())
    return existing.route === undefined || existing.route === location.search + location.hash
      ? existing
      : null;
  if (location.hash || new URLSearchParams(location.search).has("find")) return null;
  const recent = read("last:" + page());
  return recent?.version === 1 &&
    recent.page === page() &&
    (recent.route === undefined || recent.route === route())
    ? recent
    : null;
}
type LegacyTextSelection = {
  owner: string;
  startPath: number[];
  start: number;
  endPath: number[];
  end: number;
  text: string;
};
type TextSelection = LegacyTextSelection | LogicalSelectionSnapshot;
function captureSelection(): TextSelection | undefined {
  const selection = getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return;
  const logical = captureLogicalSelection(selection);
  if (logical) return logical;
  const range = selection.getRangeAt(0);
  const element =
    range.commonAncestorContainer.nodeType === 1
      ? (range.commonAncestorContainer as Element)
      : range.commonAncestorContainer.parentElement;
  const owner = element?.closest<HTMLElement>(".content [id]");
  if (!owner || selection.toString().length > 12000) return;
  const path = (node: Node) => {
    const indices: number[] = [];
    for (let current = node; current !== owner && current.parentNode; current = current.parentNode)
      indices.unshift(Array.prototype.indexOf.call(current.parentNode.childNodes, current));
    return indices;
  };
  return {
    owner: owner.id,
    startPath: path(range.startContainer),
    start: range.startOffset,
    endPath: path(range.endContainer),
    end: range.endOffset,
    text: range.toString(),
  };
}
async function restoreSelection(value: TextSelection | undefined, signal: AbortSignal) {
  if (value && typeof value === "object" && "kind" in value && value.kind === "logical") {
    await restoreLogicalSelection(value, signal);
    return;
  }
  value = value as LegacyTextSelection | undefined;
  const owner = value && document.getElementById(value.owner);
  if (!owner || !value || !Array.isArray(value.startPath) || !Array.isArray(value.endPath)) return;
  const locate = (path: number[]) =>
    path.reduce<Node | undefined>((node, index) => node?.childNodes[index], owner);
  const start = locate(value.startPath),
    end = locate(value.endPath);
  if (!start || !end) return;
  try {
    const range = document.createRange();
    range.setStart(start, value.start);
    range.setEnd(end, value.end);
    if (range.toString() === value.text) {
      getSelection()?.removeAllRanges();
      getSelection()?.addRange(range);
    }
  } catch {
    /* A changed rendering cannot safely restore this selection. */
  }
}
export function initReaderWorkspace(
  sidebar: {
    snapshot(): unknown;
    restore(value: unknown, keepFolds?: boolean, signal?: AbortSignal): void | Promise<void>;
  },
  foldWorkspace?: ReaderFoldWorkspace,
) {
  if ((window as any).__airiWorkspace) return (window as any).__airiWorkspace;
  bindReaderHistoryRoute();
  const initial = initialWorkspace();
  const folds = foldWorkspace ?? createReaderFoldWorkspace();
  const trace = new URL(location.href).searchParams.has("reader-timing");
  let active = initial?.anchor ?? "",
    restoring = true,
    leaving = false,
    timer = 0;
  let savedDocument: Snapshot | null = initial;
  let activeRestore: { cancel(): void } | undefined;
  let presentedEntry = readerHistoryEntryId(),
    presentedRoute = route();
  const source = () => (window as any).__airiSourceWorkspace;
  const search = () => window.__airiPageSearchWorkspace;
  function captureLocation(): ReaderLocation {
    const drawer = document.querySelector("#app.is-narrow:is(.left-overlay-open,.right-overlay-open)");
    const inDocument = activeReadingSurface() === "document";
    if (inDocument && drawer) {
      const scroll = documentScrollPosition();
      if (savedDocument?.scroll !== scroll) return { anchor: "", offset: 0, scroll };
    }
    if ((!inDocument || drawer) && savedDocument) {
      // A mobile drawer covers the measured reading line. Preserve the
      // current document position when focus moves to a collection link.
      const { anchor, offset, scroll, ancestors, reading } = savedDocument;
      return { anchor, offset, scroll, ancestors, reading };
    }
    return captureDocumentLocation(active);
  }
  function capture(): Snapshot {
    if (activeReadingSurface() !== "document" && savedDocument)
      return {
        ...savedDocument,
        route: location.search + location.hash,
        sidebar: sidebar.snapshot(),
        source: source()?.snapshot(),
        folds: folds.snapshot(),
        search: search()?.snapshot(),
      };
    const focused = document.activeElement as HTMLElement | null;
    // A reader who never left the beginning has an exact, layout-independent
    // destination. Sampling a text owner here would send the next visit through
    // the address, disclosure and measured-position paths for the first line.
    // The blog mirrors the visible section in its URL even at scroll zero.
    // A copied link, a native fragment change or an explicit navigation must
    // still resolve its target. Only this history entry owns the reflection.
    const atStart =
      (!location.hash || history.state?.airiReflectedLocation === route()) &&
      activeReadingSurface() === "document" &&
      documentScrollPosition() === 0;
    const value: Snapshot = {
      ...(atStart ? { anchor: "", offset: 0, scroll: 0 } : captureLocation()),
      version: 1,
      page: page(),
      route: location.search + location.hash,
      sidebar: sidebar.snapshot(),
      source: source()?.snapshot(),
      folds: folds.snapshot(),
      search: search()?.snapshot(),
      selection: captureSelection(),
      // Directory links take native focus before the departing entry is saved.
      focus: focused?.matches("#pane-left a[href],#pane-right a[href]")
        ? savedDocument?.focus
        : focused?.id || undefined,
    };
    // Retain a physical shortcut only for a real, currently mounted anchor.
    // The logical owner remains authoritative across edits and repacking.
    const shard = value.anchor && document.getElementById(value.anchor)?.closest<HTMLElement>("[data-shard]");
    if (shard && shard.id && shard.dataset.shardDigest)
      value.shard = { id: shard.id, digest: shard.dataset.shardDigest };
    savedDocument = value;
    return value;
  }
  function saveEntry(id: string | undefined, entryRoute = route()) {
    if (restoring || leaving || !id) return;
    const value = { ...capture(), route: entryRoute };
    // Keep a pending site query with its own history entry. A new visit to the
    // same URL should not reopen a previous search or reuse old result links.
    value.globalSearch = window.__airiGlobalSearchWorkspace?.snapshot();
    if (!write(id, value)) {
      write(id, { ...value, sidebar: undefined, source: undefined });
      document.documentElement.dataset.readerRestoreLimited = "storage";
      if (!document.getElementById("reader-workspace-storage-status")) {
        const notice = document.createElement("div");
        notice.id = "reader-workspace-storage-status";
        notice.className = "reader-notice reader-notice--toast";
        const message = document.createElement("span");
        message.setAttribute("role", "status");
        message.textContent = "浏览器无法保存完整的工作区状态，返回后可能需要重新打开标签。";
        const dismiss = document.createElement("button");
        dismiss.type = "button";
        dismiss.className = "reader-notice-action";
        dismiss.textContent = "关闭";
        dismiss.addEventListener("click", () => notice.remove());
        notice.append(message, dismiss);
        document.body.append(notice);
      }
    }
    write("last:" + page(), { ...value, globalSearch: undefined });
  }
  function save() {
    // A delayed save cannot assign a new native route to the previous entry.
    // Explicit departure capture still writes its own presented entry below.
    if (history.state?.[routeNamespace] !== route()) return;
    saveEntry(readerHistoryEntryId());
  }
  const schedule = () => {
    clearTimeout(timer);
    timer = window.setTimeout(save, 180);
  };
  async function restore(value = initial, focusOwner?: HTMLElement) {
    activeRestore?.cancel();
    const lifetime = new AbortController();
    const started = performance.now();
    let status = "cancelled",
      sidebarMs: number | undefined,
      foldsMs: number | undefined,
      readingMs: number | undefined,
      selectionMs: number | undefined;
    const current = {
      cancel() {
        lifetime.abort();
        cancelReaderNavigation();
      },
    };
    activeRestore = current;
    const alive = () => activeRestore === current && !lifetime.signal.aborted;
    for (const type of ["pointerdown", "keydown", "touchstart", "wheel", "pagehide"])
      addEventListener(type, current.cancel, { capture: true, passive: true, signal: lifetime.signal });
    restoring = true;
    dispatchEvent(new Event("airi:workspace-restoring"));
    try {
      if (value?.version === 1 && value.page === page()) {
        await sidebar.restore(value.sidebar, folds.accepts?.(value.folds) ?? true, lifetime.signal);
        sidebarMs = performance.now() - started;
        if (!alive()) return;
        const restored = await folds.restore(
          value.folds,
          lifetime.signal,
          value.anchor
            ? {
                owner: value.reading?.point.owner ?? value.anchor,
                screenOffset: 12 - value.offset,
                reading: value.reading,
              }
            : undefined,
        );
        foldsMs = performance.now() - started - sidebarMs;
        if (!alive()) return;
        search()?.restore(value.search);
        window.__airiGlobalSearchWorkspace?.restore(value.globalSearch);
        const target = await restoreReaderLocation(value, lifetime.signal, restored?.placed);
        if (!alive()) return;
        readingMs = performance.now() - started - sidebarMs - foldsMs;
        if (value.source)
          dispatchEvent(new CustomEvent("airi:restore-source-workspace", { detail: value.source }));
        if (!alive()) return;
        await restoreSelection(value.selection, lifetime.signal);
        selectionMs = performance.now() - started - sidebarMs - foldsMs - readingMs;
        if (!alive()) return;
        const focus = value.focus ? document.getElementById(value.focus) : null;
        focus?.focus({ preventScroll: true });
        // Only an explicit history traversal lends its departing reading focus.
        // A control or a source view that claimed focus during restore keeps it.
        if (
          focusOwner &&
          document.activeElement !== focus &&
          target &&
          document.hasFocus() &&
          activeReadingSurface() === "document" &&
          (document.activeElement === focusOwner ||
            (!focusOwner.isConnected && document.activeElement === document.body))
        ) {
          if (!target.hasAttribute("tabindex") && target.tabIndex < 0) target.tabIndex = -1;
          target.focus({ preventScroll: true });
        }
        savedDocument = value;
      }
      status = "settled";
    } catch (error) {
      if (!lifetime.signal.aborted && activeRestore === current) {
        status = "failed";
        throw error;
      }
    } finally {
      if (trace)
        console.debug(
          "[reader timing] workspace",
          JSON.stringify({
            status,
            visibility: document.visibilityState,
            focused: document.hasFocus(),
            totalMs: performance.now() - started,
            sidebarMs,
            foldsMs,
            readingMs,
            selectionMs,
          }),
        );
      lifetime.abort();
      if (activeRestore === current) {
        activeRestore = undefined;
        restoring = false;
        dispatchEvent(new Event("airi:workspace-restored"));
        // The untouched first entry also owns authored defaults. Waiting for
        // a later scroll or widget edit loses them on the first native jump.
        if (status === "settled") save();
      }
    }
  }
  const api = {
    save,
    commitRoute(mode: "push" | "replace", url: string) {
      readerHistory(mode, url, mode === "replace");
    },
    initial,
    projectFolds: folds.project,
    restore,
    capture,
    captureLocation,
    reanchor(target: HTMLElement, offset: number) {
      const owner = target.id ? target : target.closest<HTMLElement>("[id]");
      if (savedDocument && owner)
        savedDocument = {
          ...savedDocument,
          anchor: owner.id,
          reading: undefined,
          offset: owner === target ? offset : readerGeometry().top + 12 - owner.getBoundingClientRect().top,
          scroll: documentScrollPosition(),
        };
    },
    freeze() {
      save();
      leaving = true;
    },
    get restoring() {
      return restoring;
    },
  };
  (window as any).__airiWorkspace = api;
  addEventListener("airi:reading-location", (event) => {
    active = (event as CustomEvent).detail.id;
    schedule();
  });
  addEventListener("airi:workspace-changed", schedule);
  addEventListener("airi:reader-route-committed", () => {
    clearTimeout(timer);
    presentedEntry = readerHistoryEntryId();
    presentedRoute = route();
  });
  document.addEventListener("selectionchange", schedule);
  document.addEventListener("focusin", (event) => {
    const target = event.target;
    if (
      !restoring &&
      savedDocument &&
      target instanceof HTMLElement &&
      target.closest("#content-wrap .content")
    )
      savedDocument = { ...savedDocument, focus: target.id || undefined };
  });
  addEventListener("scroll", schedule, { passive: true });
  // Native navigation saves the departing entry at pagehide. Capturing again
  // on click forces a hit test and layout before the browser can navigate.
  addEventListener("pagehide", (event) => {
    clearTimeout(timer);
    if (event.persisted) save();
    else api.freeze();
  });
  addEventListener("pageshow", (event) => {
    if (event.persisted) {
      leaving = false;
      restoring = false;
      dispatchEvent(new Event("airi:reader-resume"));
    }
  });
  let handledLocation: string | undefined;
  const locationKey = () => JSON.stringify([routeRevision, readerHistoryEntryId(), route()]);
  const restoreLocation = (event: PopStateEvent | HashChangeEvent) => {
    history.scrollRestoration = "manual";
    if (handledLocation === locationKey()) return;
    clearTimeout(timer);
    // popstate already exposes the destination ID. The still-visible article
    // belongs to the entry we just left, including a camera choice made before
    // the debounced disk/workspace saves. Capture it under that previous ID.
    if (presentedEntry !== readerHistoryEntryId() || presentedRoute !== route())
      saveEntry(presentedEntry, presentedRoute);
    const id = readerHistoryEntryId(),
      value = id && read(id),
      stateRoute = history.state?.[routeNamespace];
    if (
      value?.page === page() &&
      (value.route === undefined || value.route === route()) &&
      (typeof stateRoute !== "string" || stateRoute === route())
    ) {
      const focused = document.activeElement,
        focusOwner =
          event.type === "popstate" &&
          document.hasFocus() &&
          focused instanceof HTMLElement &&
          (focused.closest("#content-wrap .content") ||
            (!focused.id && focused.matches("#pane-left [data-reader-outline] a[href]")))
            ? focused
            : undefined;
      presentedEntry = id;
      presentedRoute = route();
      handledLocation = locationKey();
      void restore(value, focusOwner).catch((error) => console.error("[reader workspace restore]", error));
      return;
    }
    bindReaderHistoryRoute();
    presentedEntry = readerHistoryEntryId();
    presentedRoute = route();
    handledLocation = locationKey();
    activeRestore?.cancel();
    cancelReaderNavigation();
    if (location.hash.includes("&airi-source=")) return;
    const target = documentHash();
    if (target) void navigateToReadingTarget(target);
    else scrollDocumentTo(0);
  };
  // One native route change may dispatch both events. It owns one reader
  // operation and one history entry, including later manual scroll/fold edits.
  addEventListener("popstate", restoreLocation);
  addEventListener("hashchange", restoreLocation);
  return api;
}
