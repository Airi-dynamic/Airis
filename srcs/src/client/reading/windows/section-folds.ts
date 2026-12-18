import { searchNavigationPending } from "../../search/ui/navigation-state";
import { setPresent } from "../../reader/presence";
import { activateReadingSurface, activeReadingSurface } from "../../reader/reader-surface.ts";
import { readerHistory, documentHash } from "../../reader/reader-workspace.ts";
import { notifyReaderLayout, readerGeometry } from "../layout/reader-geometry.ts";
import { readingHeadingBand } from "../reading-location";
import { PUBLIC_CONFIG } from "../../../shared/public-config.ts";
import {
  documentPositionFromWindow,
  documentScrollMaximum,
  scrollDocumentBy,
  scrollDocumentTo,
} from "../document-scroll";
import { reserveReadingAnchor, retainReadingAnchor } from "../reading-anchor";
import { resolveReadingPoint } from "./reading-point";
import { revealReadingInlineTarget } from "./reading-inline-viewport";
import type { ReaderPosition } from "../../reader/reader-workspace";
import { figureScrollRange, scrollFigureTo } from "../../figures/figure-scroll";
import { prepareReadingProjection, readingProjectionReady } from "./reading-projection";
import type { LogicalVisibilityReference } from "../../logical/state/logical-visibility";
import type { LogicalReadingAddress } from "../../logical/logical-document";
import { configureFigureNavigation } from "../../figures/figure-target";
export type { LogicalReadingAddress } from "../../logical/logical-document";

/** Section visibility and all navigation reveal the same persistent DOM nodes. */
const controls = new Map<string, HTMLButtonElement[]>();
let navigation = 0;
let activeNavigation: AbortController | null = null;
export type PreparedReadingTarget = {
  target: HTMLElement;
  /** The destination's visible text, fonts, images and geometry were prepared
   * together; no speculative frame delay is needed after its commit. */
  layoutReady?: boolean;
  commit(): HTMLElement | Promise<HTMLElement>;
  release(): void;
};
export type PreparedReadingTargets = {
  targets: HTMLElement[];
  layoutReady?: boolean;
  commit(): HTMLElement[] | Promise<HTMLElement[]>;
  release(): void;
};
export type SectionFoldChange = { id: string; folded: boolean };
export type SectionFoldChanges = AsyncIterable<SectionFoldChange> | Iterable<SectionFoldChange>;
export type ReadingTargetOptions = {
  signal?: AbortSignal;
  /** Returning to a saved reading point preserves independent navigation UI. */
  intent?: "navigation" | "restore";
  /** Resolve only inside the supplied native destination. The same resolver
   * measures a private prepared window before its single visible commit. */
  range?: (target: Element) => Range | null;
  block?: ScrollLogicalPosition;
  fraction?: number;
  endAnchor?: string;
  endBefore?: string;
  container?: string;
  focus?: boolean;
  offset?: number;
  screenOffset?: number;
  reading?: ReaderPosition;
};
type NavigationPreparation = {
  setSectionFolds?: (
    changes: SectionFoldChanges,
    signal: AbortSignal,
    beforePlacement?: () => void,
  ) => Promise<void>;
  setDisclosure?: (
    address: ReadingDisclosureAddress,
    expanded: boolean,
    signal: AbortSignal,
    beforePlacement?: () => void,
  ) => Promise<HTMLElement | null>;
  disclosureReturn?: (id: string, signal: AbortSignal) => Promise<string | null>;
  prepareAddress?: (
    address: LogicalReadingAddress,
    signal: AbortSignal,
    options?: ReadingTargetOptions,
  ) => Promise<PreparedReadingTarget | null>;
  prepareOwner?: (
    id: string,
    signal: AbortSignal,
    options?: ReadingTargetOptions,
  ) => Promise<PreparedReadingTarget | null>;
  prepareOwners?: (ids: string[], signal: AbortSignal) => Promise<PreparedReadingTargets | null>;
  revealOwner?: (id: string, signal?: AbortSignal) => Promise<HTMLElement | null>;
  revealWindow?: (id: string, signal?: AbortSignal) => Promise<HTMLElement | null>;
  warmViewport?: (target?: Element | null, signal?: AbortSignal) => Promise<void>;
  warmHeadings?: (target?: Element | null) => Promise<void>;
};
export type ReadingDisclosureAddress = { id: string; key?: string };
let historyInitialized = false;
function initNavigationHistory(): void {
  if (historyInitialized) return;
  historyInitialized = true;
  const navigate = () => {
    try {
      // The workspace owns native routes once installed. Its route identity
      // distinguishes a fragment jump from a saved Back/Forward checkout.
      if ((window as any).__airiWorkspace || location.hash.includes("&airi-source=")) return;
      const id = documentHash();
      if (id) void navigateToReadingTarget(id);
    } catch {
      /* malformed foreign hash */
    }
  };
  addEventListener("hashchange", navigate);
  addEventListener("popstate", navigate);
}
const preparation: NavigationPreparation = {};
export const readingDisclosureReturn = (id: string, signal: AbortSignal): Promise<string | null> =>
  preparation.disclosureReturn?.(id, signal) ?? Promise.resolve(null);
export function setReadingDisclosure(
  target: string | HTMLElement,
  expanded: boolean,
  prepareReturn?: (signal: AbortSignal) => Promise<void>,
): Promise<HTMLElement | null> | undefined {
  if (!preparation.setDisclosure) return;
  const address =
    typeof target === "string" ? { id: target } : { id: target.id, key: target.dataset.logicalNode };
  return prepareDisclosureChange(async (signal, beforePlacement) => {
    // Resolve a footer's destination before its readable body is retired.
    if (prepareReturn) await prepareReturn(signal);
    return preparation.setDisclosure!(address, expanded, signal, beforePlacement);
  });
}
export function setReadingSectionFolds(
  changes: (signal: AbortSignal) => SectionFoldChanges,
): Promise<void> | undefined {
  if (preparation.setSectionFolds)
    return prepareDisclosureChange((signal, beforePlacement) =>
      preparation.setSectionFolds!(changes(signal), signal, beforePlacement),
    );
}
export async function setReadingProjection(
  reference: LogicalVisibilityReference,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const captured = structuredClone(reference);
  await readingProjectionReady(signal ?? new AbortController().signal);
  signal?.throwIfAborted();
  return prepareDisclosureChange(async (lifetime, beforePlacement) => {
    const prepared = await prepareReadingProjection(captured, lifetime);
    try {
      lifetime.throwIfAborted();
      await prepared.commit(beforePlacement);
    } finally {
      prepared.release();
    }
  }, signal);
}
function prepareDisclosureChange<T>(
  prepare: (signal: AbortSignal, beforePlacement?: () => void) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  cancelReaderNavigation();
  const lifetime = new AbortController();
  activeNavigation = lifetime;
  const abort = () => lifetime.abort();
  signal?.addEventListener("abort", abort, { once: true });
  for (const event of [
    "wheel",
    "pointerdown",
    "touchstart",
    "keydown",
    "pagehide",
    "compiler:patch-committed",
  ])
    addEventListener(event, () => lifetime.abort(), {
      capture: true,
      passive: true,
      signal: lifetime.signal,
    });
  const geometry = readerGeometry(),
    content = document.getElementById("content-wrap"),
    reservation = content
      ? reserveReadingAnchor(
          content,
          (geometry.content.left + geometry.content.right) / 2,
          geometry.top + 24,
          lifetime.signal,
        )
      : null;
  content?.setAttribute("aria-busy", "true");
  return prepare(lifetime.signal, reservation?.release).finally(() => {
    signal?.removeEventListener("abort", abort);
    reservation?.release();
    lifetime.abort();
    if (activeNavigation === lifetime) {
      activeNavigation = null;
      content?.removeAttribute("aria-busy");
    }
  });
}
export function configureReaderNavigation(next: NavigationPreparation): () => void {
  Object.assign(preparation, next);
  initNavigationHistory();
  return () => {
    for (const key of Object.keys(next) as (keyof NavigationPreparation)[])
      if (preparation[key] === next[key]) delete preparation[key];
  };
}
/** A caller protecting the departure releases its reservation exactly before
 * the prepared native destination replaces the reading window. */
export async function materializeReadingTarget(
  id: string,
  signal?: AbortSignal,
  beforePlacement?: () => void,
  options?: ReadingTargetOptions,
): Promise<HTMLElement | null> {
  signal?.throwIfAborted();
  if (beforePlacement && preparation.prepareOwner) {
    const prepared = await preparation.prepareOwner(id, signal ?? new AbortController().signal, options);
    if (prepared)
      try {
        signal?.throwIfAborted();
        beforePlacement();
        return await prepared.commit();
      } finally {
        prepared.release();
      }
  }
  const target = (await preparation.revealOwner?.(id, signal)) ?? document.getElementById(id);
  signal?.throwIfAborted();
  const { prepareFigureTarget } = await import("../../figures/figure-target");
  return (await prepareFigureTarget(id, signal)) ?? target;
}
/** Search and outline navigation prepare the same bounded destination band. */
export async function warmReadingViewport(target: Element, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const job = Promise.all([preparation.warmViewport?.(target, signal), preparation.warmHeadings?.(target)]);
  if (!signal) {
    await job;
    return;
  }
  // A shared live layout can finish for its other users. The cancelled search
  // stops waiting immediately; its extra body band observes this same signal.
  await new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    job.then(
      () => {
        signal.removeEventListener("abort", abort);
        if (signal.aborted) reject(signal.reason);
        else resolve();
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}
/** Selection endpoints share one native preparation. Loading the second end
 * must not retire the first end before the native range can be installed. */
export async function materializeReadingTargets(
  ids: string[],
  signal: AbortSignal,
): Promise<HTMLElement[] | null> {
  signal.throwIfAborted();
  const unique = [...new Set(ids)];
  if (!unique.length) return [];
  if (preparation.prepareOwners) {
    const prepared = await preparation.prepareOwners(unique, signal);
    if (!prepared) return null;
    try {
      signal.throwIfAborted();
      return await prepared.commit();
    } finally {
      prepared.release();
    }
  }
  const targets = await Promise.all(unique.map((id) => materializeReadingTarget(id, signal)));
  signal.throwIfAborted();
  return targets.every((target): target is HTMLElement => target !== null) ? targets : null;
}
export const cancelReaderNavigation = () => {
  navigation++;
  activeNavigation?.abort();
};
let foldRevision = 0;
let finishFold: (() => void) | undefined;
let activeFold: { key?: object; apply: (edit: () => void) => void } | undefined;
/** One drag keeps one reading identity even while its body is hidden. Only
 * that bounded shard is pinned; neighboring layout uses the navigation lane. */
export function preserveReadingPosition(
  edit: () => void,
  key?: object,
  anchor?: { element: HTMLElement; top: number },
): void {
  if (key && activeFold?.key === key) {
    activeFold.apply(edit);
    return;
  }
  finishFold?.();
  cancelReaderNavigation();
  const revision = ++foldRevision,
    geometry = readerGeometry();
  const reading = activeReadingSurface() === "document";
  const saved = reading ? null : (window as any).__airiWorkspace?.capture();
  const hit = !reading
    ? document.getElementById(saved?.anchor ?? "")
    : document.elementFromPoint((geometry.content.left + geometry.content.right) / 2, geometry.top + 24);
  let readPoint =
    anchor?.element ??
    hit?.closest<HTMLElement>(
      ".content p,.content li,.content pre,.content h1,.content h2,.content h3,.content h4,.content h5,.content h6,.content [data-reader-section]",
    ) ??
    null;
  if (!readPoint) {
    edit();
    dispatchEvent(
      new CustomEvent("airi:reader-fold", { detail: { revision, status: "settled", target: null } }),
    );
    return;
  }
  const originalTop = anchor?.top ?? readPoint.getBoundingClientRect().top;
  const owner = readPoint?.closest<HTMLElement>("[id]"),
    identity = owner?.id;
  const path: number[] = [];
  for (let n: Element | null = readPoint; n && n !== owner; n = n.parentElement)
    path.unshift([...n.parentElement!.children].indexOf(n));
  const ancestors: HTMLElement[] = [];
  for (
    let section = readPoint?.closest<HTMLElement>("[data-reader-section]");
    section;
    section = section.parentElement?.closest<HTMLElement>("[data-reader-section]") ?? null
  ) {
    const heading = section.querySelector<HTMLElement>(":scope > .section-head");
    if (heading) ancestors.push(heading);
  }
  const root = document.documentElement,
    previous = root.style.overflowAnchor;
  root.style.overflowAnchor = "none";
  const lifetime = new AbortController();
  let frame = 0,
    lastEdit = performance.now(),
    quiet = lastEdit,
    lastTop = NaN,
    lastHeight = NaN,
    warming = false;
  const visible = (n: HTMLElement | null) =>
    n?.isConnected && !n.closest("[hidden]") && n.getClientRects().length;
  const target = () => {
    if (!readPoint?.isConnected && identity) {
      const restored = document.getElementById(identity);
      readPoint = path.reduce<Element | null>(
        (node, index) => node?.children[index] ?? null,
        restored,
      ) as HTMLElement | null;
    }
    return visible(readPoint) ? readPoint : (ancestors.find((n) => visible(n)) ?? null);
  };
  let landed: HTMLElement | null = null;
  const place = () => {
    const node = target();
    if (!node) return;
    landed = node;
    const desired = node === readPoint ? originalTop : readerGeometry().top + 12;
    const delta = node.getBoundingClientRect().top - desired;
    if (Math.abs(delta) > 0.1) scrollDocumentBy(delta);
    if (!reading)
      (window as any).__airiWorkspace?.reanchor(
        node,
        readerGeometry().top + 12 - node.getBoundingClientRect().top,
      );
  };
  const finish = (status = "cancelled") => {
    cancelAnimationFrame(frame);
    lifetime.abort();
    root.style.overflowAnchor = previous;
    if (finishFold === cancel) {
      finishFold = undefined;
      activeFold = undefined;
    }
    dispatchEvent(
      new CustomEvent("airi:reader-fold", { detail: { revision, status, target: landed?.id || identity } }),
    );
  };
  const cancel = () => finish();
  finishFold = cancel;
  const stopForInput = (event: Event) => {
    if (
      event instanceof KeyboardEvent &&
      key &&
      event.target === key &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)
    )
      return;
    cancel();
  };
  for (const type of ["wheel", "touchstart", "pointerdown", "keydown", "pagehide", "airi:reader-surface"])
    addEventListener(type, stopForInput, { passive: true, capture: true, signal: lifetime.signal });
  const warm = () => {
    const node = target();
    if (!node || warming || lifetime.signal.aborted) return;
    const jobs: Promise<unknown>[] = [];
    if (preparation.warmViewport) jobs.push(preparation.warmViewport(node, lifetime.signal));
    if (preparation.warmHeadings) jobs.push(preparation.warmHeadings(node));
    node.dispatchEvent(
      new CustomEvent("airi:materialize", {
        bubbles: true,
        detail: { pin: true, waitUntil: (job: Promise<void>) => jobs.push(job) },
      }),
    );
    warming = true;
    Promise.all(jobs)
      .then(
        () => {
          if (!lifetime.signal.aborted) place();
        },
        (error) => {
          if (!lifetime.signal.aborted) {
            console.error("[reader fold]", error);
            finish("failed");
          }
        },
      )
      .finally(() => {
        warming = false;
      });
  };
  const tick = () => {
    frame = 0;
    if (lifetime.signal.aborted) return;
    place();
    const node = target(),
      top = node?.getBoundingClientRect().top ?? NaN,
      height = documentScrollMaximum(),
      now = performance.now();
    if (Math.abs(top - lastTop) > 0.5 || Math.abs(height - lastHeight) > 0.5 || warming) quiet = now;
    lastTop = top;
    lastHeight = height;
    if (now - lastEdit > PUBLIC_CONFIG.reader.search.focusTimeoutMs) {
      finish("timeout");
      return;
    }
    if (node && !warming && now - lastEdit >= 350 && now - quiet >= 250) {
      finish("settled");
      return;
    }
    frame = requestAnimationFrame(tick);
  };
  const apply = (change: () => void) => {
    // Pin before shrinking a section: otherwise a rapid reverse can lose its
    // original paragraph to the normal offscreen eviction queue.
    readPoint?.dispatchEvent(new CustomEvent("airi:materialize", { bubbles: true, detail: { pin: true } }));
    lastEdit = quiet = performance.now();
    try {
      change();
      place();
      warm();
    } catch (error) {
      finish("failed");
      throw error;
    }
    if (!frame) frame = requestAnimationFrame(tick);
  };
  activeFold = { key, apply };
  apply(edit);
}
function sync(body: HTMLElement): void {
  if (body.hasAttribute("data-context-body")) {
    for (const button of (body.closest(".section-head") ?? body.closest(".context-host"))?.querySelectorAll(
      "[data-context-collapse]",
    ) ?? [])
      if (button.getAttribute("aria-controls") === body.id)
        button.setAttribute("aria-expanded", String(!body.hidden));
    dispatchEvent(new CustomEvent("airi:context-visibility", { detail: { body, expanded: !body.hidden } }));
  }
  syncSectionFoldControls(body);
}
export function syncSectionFoldControls(body: HTMLElement): void {
  for (const button of controls.get(body.id) ?? []) {
    button.setAttribute("aria-expanded", String(!body.hidden));
    const number = document.getElementById(body.dataset.sectionBody ?? "")?.dataset.sectionNumber ?? "";
    button.setAttribute("aria-label", `${body.hidden ? "展开" : "折叠"}章节 ${number}`);
  }
}
function changed(body?: HTMLElement | HTMLElement[]): void {
  dispatchEvent(
    new CustomEvent("airi:section-visibility", {
      detail: Array.isArray(body) ? { bodies: body } : { body },
    }),
  );
  notifyReaderLayout("section");
}
export function setSectionFolded(id: string, folded: boolean, reason = "manual", notify = true): void {
  const body = document.getElementById(`${id}-body`);
  if (!body || body.hidden === folded) return;
  if (notify)
    dispatchEvent(new CustomEvent("airi:section-before-visibility", { detail: { bodies: [body] } }));
  setPresent(body, !folded, { from: "none" });
  body.dataset.foldReason = reason;
  sync(body);
  if (notify) changed(body);
}
export function revealAncestors(target: Element): void {
  let updated = false;
  const bodies: HTMLElement[] = [];
  for (let el: Element | null = target; el; el = el.parentElement) {
    if (
      el instanceof HTMLDetailsElement &&
      !el.open &&
      !el.querySelector(":scope > summary")?.contains(target)
    ) {
      el.open = true;
      updated = true;
    }
    if (el instanceof HTMLElement && el.hasAttribute("data-search-folded") && el.hidden) {
      el.hidden = false;
      sync(el);
      bodies.push(el);
      updated = true;
    }
  }
  if (updated) changed(bodies);
}
/** Resolve a viewport offset against either a private prepared tree or the
 * committed document. Both phases use exactly the same reading placement. */
export function readingTargetOffset(
  target: Element,
  options: ReadingTargetOptions,
  scope: ParentNode = document,
  geometry = readerGeometry(),
): number {
  const find = (id: string) => scope.querySelector<HTMLElement>(`[id="${CSS.escape(id)}"]`);
  // A card title may follow a tall cover. Landing on the title alone can
  // leave the reading line inside the next card, changing the URL on arrival.
  const heading =
    options.offset === undefined &&
    options.screenOffset === undefined &&
    !options.reading &&
    /^H[1-6]$/.test(target.tagName);
  const band =
    heading && options.fraction === undefined && !options.block && !options.container
      ? readingHeadingBand(target)
      : target;
  const head = heading ? target.closest(".section-head") : null;
  const surface = options.container ? (target.closest(options.container) ?? target) : (head ?? band);
  const range = options.range?.(target);
  if (options.range && (!range || !target.contains(range.commonAncestorContainer)))
    throw Error("目标文字尚不能在准备的正文中定位");
  const rect = range ? range.getBoundingClientRect() : surface.getBoundingClientRect();
  // A long Context keeps its controls above the continuous phases. Its
  // local sticky toolbar must not cover a phase or source target after a jump.
  const toolbar = target
    .closest(".ctx-context")
    ?.querySelector<HTMLElement>(":scope > .ctx-toolbar,:scope > .ctx-body > .ctx-toolbar");
  const toolbarStyle = toolbar ? getComputedStyle(toolbar) : null;
  const top =
    toolbarStyle?.position === "sticky"
      ? Math.max(geometry.top, Number.parseFloat(toolbarStyle.top) || 0) + toolbar!.offsetHeight
      : geometry.top;
  if (surface === band && band !== target && !range) {
    const height = geometry.content.bottom - top;
    if (rect.height <= height) return rect.top + rect.height / 2 - (top + height / 2);
    return Math.max(
      rect.top - top - 12,
      target.getBoundingClientRect().bottom - geometry.content.bottom + 12,
    );
  }
  let y =
    options.screenOffset === undefined
      ? rect.top - top - 12 + (options.offset ?? 0)
      : rect.top - geometry.top - options.screenOffset;
  const point = options.reading && resolveReadingPoint(options.reading.point, scope);
  if (point) {
    const range = document.createRange();
    range.setStart(point.node, point.offset);
    range.setEnd(point.node, Math.min(point.node.length, point.offset + 1));
    const line = range.getBoundingClientRect();
    if (line.height > 0)
      y =
        line.top +
        line.height * options.reading!.fraction -
        Math.max(top + 12, geometry.top + options.reading!.screenOffset);
  } else if (options.fraction !== undefined) {
    const end = options.endBefore
      ? find(options.endBefore)?.getBoundingClientRect().top
      : options.endAnchor
        ? find(options.endAnchor)?.getBoundingClientRect().bottom
        : undefined;
    const extent =
      end === undefined
        ? rect.height
        : options.endBefore
          ? Math.max(1, end - rect.top)
          : Math.max(rect.height, end - rect.top);
    y += extent * Math.min(1, Math.max(0, options.fraction));
  } else if (options.block === "center")
    y = range
      ? rect.top + rect.height / 2 - (geometry.top + innerHeight) / 2
      : y - (innerHeight - top - rect.height) / 2;
  else if (options.block === "end") y -= innerHeight - top - rect.height - 12;
  return y;
}

export function navigateToReadingTarget(
  targetOrId: Element | string,
  options: ReadingTargetOptions = {},
): Promise<void> {
  return options.signal?.aborted
    ? Promise.resolve()
    : navigateReadingTarget(targetOrId, options, options.signal);
}
/** Public typed navigation participates in the native reading transaction.
 * Cancellation, missing members and failed preparations belong to its caller;
 * they must not be mistaken for a successfully revealed inspection member. */
export function navigateToReadingAddress(
  address: LogicalReadingAddress,
  options: ReadingTargetOptions = {},
  signal?: AbortSignal,
): Promise<void> {
  signal ??= options.signal;
  signal?.throwIfAborted();
  const captured: LogicalReadingAddress =
    address.kind === "owner"
      ? { kind: "owner", id: address.id }
      : { kind: "source-member", source: address.source, key: address.key };
  return navigateReadingTarget(
    captured,
    { ...options },
    signal && options.signal ? AbortSignal.any([signal, options.signal]) : (signal ?? options.signal),
  );
}
async function navigateReadingTarget(
  targetOrId: Element | string | LogicalReadingAddress,
  options: ReadingTargetOptions,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    if (typeof targetOrId === "object" && !(targetOrId instanceof Element)) signal.throwIfAborted();
    return;
  }
  const address = typeof targetOrId === "object" && !(targetOrId instanceof Element) ? targetOrId : null;
  finishFold?.();
  activateReadingSurface("document", "navigation");
  activeNavigation?.abort();
  const lifetime = new AbortController();
  activeNavigation = lifetime;
  const revision = ++navigation;
  const id = address
    ? address.kind === "owner"
      ? address.id
      : ""
    : typeof targetOrId === "string"
      ? targetOrId
      : (targetOrId as Element).id;
  const abort = () => lifetime.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const started = performance.now();
  let presentedAt: number | undefined, targetReadyAt: number | undefined, commitReadyAt: number | undefined;
  const deadline = started + PUBLIC_CONFIG.reader.search.focusTimeoutMs;
  let status = "cancelled";
  // The settled target is published so reading state lights the block the reader actually landed on.
  let landed: Element | null = null;
  let prepared: PreparedReadingTarget | null = null;
  const timeout = setTimeout(
    () => {
      status = "timeout";
      lifetime.abort();
    },
    Math.max(1, deadline - started),
  );
  const alive = () => !lifetime.signal.aborted && revision === navigation && !searchNavigationPending();
  // Keep the current reading point while a cold destination changes offscreen
  // geometry. User input cancels this reservation instead of fighting it.
  const contentWrap = document.getElementById("content-wrap");
  contentWrap?.setAttribute("aria-busy", "true");
  const geometry = readerGeometry();
  const reservation = contentWrap
    ? reserveReadingAnchor(
        contentWrap,
        (geometry.content.left + geometry.content.right) / 2,
        innerHeight / 2,
        lifetime.signal,
      )
    : null;
  const reservationReadyAt = performance.now();
  for (const event of ["wheel", "pointerdown", "touchstart", "keydown", "compiler:patch-committed"])
    addEventListener(event, () => lifetime.abort(), {
      capture: true,
      passive: true,
      signal: lifetime.signal,
    });
  // A cancelled navigation stops waiting; its immutable resource can still enter the cache.
  const wait = <T>(job: Promise<T>): Promise<T | undefined> =>
    new Promise((resolve, reject) => {
      if (lifetime.signal.aborted) return resolve(undefined);
      const aborted = () => resolve(undefined);
      lifetime.signal.addEventListener("abort", aborted, { once: true });
      job.then(
        (value) => {
          lifetime.signal.removeEventListener("abort", aborted);
          resolve(value);
        },
        (error) => {
          lifetime.signal.removeEventListener("abort", aborted);
          reject(error);
        },
      );
    });
  dispatchEvent(
    new CustomEvent("airi:reader-navigation", {
      detail: { active: true, id, address, revision, intent: options.intent ?? "navigation" },
    }),
  );
  const perform = async () => {
    try {
      let target: Element | null = address
        ? null
        : typeof targetOrId === "string"
          ? document.getElementById(targetOrId)
          : (targetOrId as Element);
      if (address) {
        if (!preparation.prepareAddress) throw Error("当前阅读器尚未提供逻辑地址事务");
        prepared = (await wait(preparation.prepareAddress(address, lifetime.signal, options))) ?? null;
        if (!alive()) return;
        if (!prepared) throw Error("当前文档中没有可呈现的逻辑地址");
        target = prepared.target;
      } else if (id && preparation.prepareOwner) {
        prepared = (await wait(preparation.prepareOwner(id, lifetime.signal, options))) ?? null;
        if (!alive()) return;
        if (prepared) target = prepared.target;
      } else {
        if (target) revealAncestors(target);
        if (id && preparation.revealOwner)
          target = (await wait(preparation.revealOwner(id, lifetime.signal))) ?? target;
      }
      if (!target && id && preparation.revealWindow)
        target = (await wait(preparation.revealWindow(id, lifetime.signal))) ?? target;
      if ((!prepared && !target?.isConnected) || !target || !alive()) return;
      if (!prepared) revealAncestors(target);
      if (target instanceof HTMLElement && target.hasAttribute("data-section-context")) {
        const body = target.querySelector<HTMLElement>("[data-context-body]");
        if (body?.hidden) target.querySelector<HTMLButtonElement>("[data-context-collapse]")?.click();
      }
      const place = () => {
        if (!target?.isConnected) return;
        // A graph owns its two-dimensional pan. Reveal a nested node there
        // before settling the outer document; scrolling only the document would
        // target an offscreen stage coordinate that its viewport still clips.
        const viewport = target.closest<HTMLElement>(".dg-viewport,.af-scroll");
        if (viewport && viewport !== target) {
          const bounds = viewport.getBoundingClientRect();
          const rect = target.getBoundingClientRect();
          const left = bounds.left + viewport.clientLeft;
          const top = bounds.top + viewport.clientTop;
          const scrolling = figureScrollRange(viewport);
          const reveal = (start: number, end: number, origin: number, size: number) =>
            end - start > size || start < origin ? start - origin : Math.max(0, end - origin - size);
          const x = Math.max(
            0,
            Math.min(
              scrolling.maximumLeft,
              scrolling.left + reveal(rect.left, rect.right, left, scrolling.width),
            ),
          );
          const y = Math.max(
            0,
            Math.min(
              scrolling.maximumTop,
              scrolling.top + reveal(rect.top, rect.bottom, top, scrolling.height),
            ),
          );
          if (Math.abs(x - scrolling.left) > 0.1 || Math.abs(y - scrolling.top) > 0.1)
            scrollFigureTo(viewport, { left: x, top: y });
        }
        revealReadingInlineTarget(target, options.reading?.point);
        const geometry = readerGeometry(),
          y = scrollY + readingTargetOffset(target, options, document, geometry);
        const logical = documentPositionFromWindow(y);
        // A measured window can extend the document while the pane bounds
        // remain stable. Clamp against the document's current scroll range.
        const maximum = documentScrollMaximum();
        const destination = Math.max(0, Math.min(maximum, logical));
        if (new URL(location.href).searchParams.has("reader-timing"))
          console.debug(
            "[reader timing] placement",
            JSON.stringify({
              id,
              readingOwner: options.reading?.point.owner,
              screenOffset: options.reading?.screenOffset,
              offset: options.screenOffset,
              physicalY: y,
              logical,
              destination,
              maximum,
            }),
          );
        scrollDocumentTo(destination);
        return { destination, boundary: logical < 0 ? "start" : logical > maximum ? "end" : null };
      };
      const prepare = async () => {
        if (!target) return;
        const jobs: Promise<unknown>[] = [];
        if (preparation.warmViewport) jobs.push(preparation.warmViewport(target, lifetime.signal));
        if (preparation.warmHeadings) jobs.push(preparation.warmHeadings(target));
        const detail = {
          pin: true,
          signal: lifetime.signal,
          waitUntil: (job: Promise<void>) => jobs.push(job),
        };
        target.dispatchEvent(new CustomEvent("airi:materialize", { bubbles: true, detail }));
        await wait(Promise.all(jobs));
      };
      if (!prepared) {
        // The native target already belongs to the reader's stable skeleton.
        // Restore the direct reader's placement-before-warming order: nearby
        // fonts and visual owners must see the destination on screen rather
        // than wait behind the former reading point's reservation.
        reservation?.release();
        place();
        presentedAt = performance.now();
        await prepare();
      }
      if (!alive()) return;
      targetReadyAt = performance.now();
      reservation?.release();
      if (prepared) {
        const committed = await wait(Promise.resolve(prepared.commit()));
        if (!committed || !alive()) return;
        target = committed;
        revealAncestors(target);
      }
      commitReadyAt = performance.now();
      place();
      presentedAt ??= performance.now();
      const pendingLayout = () => {
        const geometry = readerGeometry();
        return (
          target.closest("[data-visual-layout-pending],[data-visual-layout-deferred]") ||
          document
            .elementFromPoint(
              Math.max(
                geometry.content.left + 1,
                Math.min(geometry.content.right - 1, (geometry.content.left + geometry.content.right) / 2),
              ),
              geometry.top + 16,
            )
            ?.closest("[data-visual-layout-pending]")
        );
      };
      const settle = () => {
        status = "settled";
        landed = target;
        if (
          options.intent !== "restore" &&
          !options.reading &&
          !options.range &&
          options.fraction === undefined &&
          target.id
        ) {
          // An explicit stage, card or heading remains the reading point
          // through subsequent layout, until new reader input releases it.
          const destination = target.id;
          const inset = target.getBoundingClientRect().top - readerGeometry().top;
          const headingId = /^H[1-6]$/.test(target.tagName) ? destination : undefined;
          retainReadingAnchor({
            headingId,
            get screenY() {
              const { top, content } = readerGeometry();
              if (!headingId) return top + inset;
              // A short document can place the last title below the entire
              // next viewport after a resize. Keep that title in sight.
              const height = document.getElementById(headingId)?.getBoundingClientRect().height ?? 0;
              const available = Math.max(0, content.bottom - top - height);
              return top + (inset > available ? available / 2 : inset);
            },
            resolveY: () => document.getElementById(destination)?.getBoundingClientRect().top ?? null,
          });
        }
        if (options.focus && target instanceof HTMLElement) {
          if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
          target.focus({ preventScroll: true });
        }
      };
      if (prepared?.layoutReady && !pendingLayout()) {
        settle();
        return;
      }
      let stable = 0,
        lastTop = Number.NaN,
        lastHeight = Number.NaN;
      let lastBounds: number[] = [];
      let lastPlacement: ReturnType<typeof place>;
      let quietSince = performance.now(),
        lastWarm = performance.now();
      // Boot still has its own visible-band preparation, paint and visual
      // owner barrier after restore. For plain text, compare two successive
      // placements with settled fonts here. Waiting out the live navigation
      // frame count as well can add seconds on a slow compositor.
      const bootText =
        !prepared &&
        options.intent === "restore" &&
        document.documentElement.classList.contains("is-booting") &&
        target.matches("p,h1,h2,h3,h4,h5,h6,.reader-list-line,.section-source-pair") &&
        !target.querySelector("img,video,iframe,[data-diagram]") &&
        !target.closest("[data-diagram]");
      while (alive() && target.isConnected && performance.now() < deadline) {
        if (!lastWarm || (stable === 0 && performance.now() - lastWarm > 160)) {
          lastWarm = performance.now();
          await prepare();
          if (!alive()) return;
          place();
        }
        await wait(new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
        if (!alive()) return;
        const rect = target.getBoundingClientRect();
        const geometry = readerGeometry();
        const pending = pendingLayout();
        const placement = place();
        const bounds = [
          geometry.top,
          ...[geometry.content, geometry.workspace].flatMap((box) => [
            box.left,
            box.right,
            box.top,
            box.bottom,
          ]),
        ];
        // A distant native mirror may refine the document's total height while
        // this target and its bounded owners are already stable. Only a clamped
        // placement depends on that distant edge; real viewport/target changes
        // still restart the quiet period, as does any pending nearby owner.
        const unchanged =
          Math.abs(rect.top - lastTop) <= 0.5 &&
          Math.abs(rect.height - lastHeight) <= 0.5 &&
          bounds.every((value, index) => Math.abs(value - lastBounds[index]) <= 0.5) &&
          placement?.boundary === lastPlacement?.boundary &&
          (!placement?.boundary || Math.abs(placement.destination - lastPlacement!.destination) <= 0.5) &&
          !pending;
        stable = unchanged ? stable + 1 : 0;
        if (!unchanged) quietSince = performance.now();
        lastTop = rect.top;
        lastHeight = rect.height;
        lastBounds = bounds;
        lastPlacement = placement;
        if (
          (bootText && unchanged && document.fonts.status === "loaded") ||
          (stable >= PUBLIC_CONFIG.reader.search.focusStableFrames &&
            (prepared?.layoutReady ||
              (performance.now() - quietSince >= 250 && performance.now() - started >= 350)))
        ) {
          settle();
          break;
        }
      }
      if (alive() && status !== "settled") status = "timeout";
    } catch (error) {
      if (lifetime.signal.aborted) {
        if (address) throw error;
      } else {
        status = "failed";
        if (address) throw error;
        console.error("[reader navigation]", error);
      }
    } finally {
      if (new URL(location.href).searchParams.has("reader-timing"))
        console.debug(
          "[reader timing] navigation",
          JSON.stringify({
            id,
            status,
            reservationMs: reservationReadyAt - started,
            targetMs: targetReadyAt === undefined ? null : targetReadyAt - reservationReadyAt,
            commitMs:
              commitReadyAt === undefined || targetReadyAt === undefined
                ? null
                : commitReadyAt - targetReadyAt,
            placementMs:
              presentedAt === undefined || commitReadyAt === undefined
                ? null
                : presentedAt - (prepared ? commitReadyAt : reservationReadyAt),
            presentedMs: presentedAt === undefined ? null : presentedAt - started,
            settledMs: performance.now() - started,
          }),
        );
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      reservation?.release();
      prepared?.release();
      lifetime.abort();
      if (activeNavigation === lifetime) {
        activeNavigation = null;
        contentWrap?.removeAttribute("aria-busy");
      }
      dispatchEvent(
        new CustomEvent("airi:reader-navigation", {
          detail: {
            active: false,
            id,
            address,
            revision,
            status,
            target: landed,
            intent: options.intent ?? "navigation",
          },
        }),
      );
    }
  };
  await perform();
  if (address && status !== "settled" && status !== "failed")
    throw new DOMException(
      status === "timeout" ? "逻辑地址导航超时" : "逻辑地址导航已取消",
      status === "timeout" ? "TimeoutError" : "AbortError",
    );
}
export async function revealAndScroll(
  target: Element,
  block: ScrollLogicalPosition = "start",
  _behavior: ScrollBehavior = "instant",
): Promise<void> {
  return navigateToReadingTarget(target, { block });
}
function controlsIn(scope: Element | Document): HTMLButtonElement[] {
  return [
    ...(scope instanceof HTMLButtonElement && scope.matches("[data-section-toggle]") ? [scope] : []),
    ...scope.querySelectorAll<HTMLButtonElement>("[data-section-toggle]"),
  ];
}
function mountControls(scope: Element | Document, synchronize = true): void {
  for (const button of controlsIn(scope)) {
    const id = button.getAttribute("aria-controls")!;
    const group = controls.get(id) ?? [];
    if (!group.includes(button)) group.push(button);
    controls.set(id, group);
    const body = document.getElementById(id);
    if (body && synchronize) sync(body);
  }
}
function releaseControls(scope: Element): void {
  for (const button of controlsIn(scope)) {
    const id = button.getAttribute("aria-controls")!,
      group = controls.get(id)?.filter((known) => known !== button);
    if (group?.length) controls.set(id, group);
    else controls.delete(id);
  }
}
function indexControls(): void {
  controls.clear();
  mountControls(document, Boolean(document.querySelector("article[data-logical-window]")));
}
export function initSectionFolds(): void {
  configureFigureNavigation((target, signal) =>
    navigateToReadingTarget(target, { block: "center", focus: true, signal }),
  );
  indexControls();
  document.addEventListener(
    "airi:content-materialized",
    (event) => {
      const scope = (event as CustomEvent<{ root?: Element }>).detail?.root;
      if (scope instanceof Element) mountControls(scope);
    },
    true,
  );
  document.addEventListener(
    "airi:content-evicting",
    (event) => {
      const scope = (event as CustomEvent<{ root?: Element }>).detail?.root;
      if (scope instanceof Element) releaseControls(scope);
    },
    true,
  );
  // A development patch may replace headings or the TOC. Their buttons are
  // compiled expanded; restore each one from the body it controls.
  addEventListener("compiler:patch-committed", (event) => {
    if (!(event as CustomEvent<{ outline?: boolean }>).detail?.outline) return;
    indexControls();
    for (const id of controls.keys()) {
      const body = document.getElementById(id);
      if (body) sync(body);
    }
  });
  for (const event of ["wheel", "pointerdown", "touchstart", "keydown"])
    addEventListener(event, cancelReaderNavigation, { capture: true, passive: true });
  addEventListener("airi:search-state", (event) => {
    if ((event as CustomEvent).detail?.active) {
      finishFold?.();
      cancelReaderNavigation();
    }
  });
  document.addEventListener("click", (event) => {
    const origin = event.target instanceof Element ? event.target : null;
    const collapse = origin?.closest<HTMLButtonElement>("button[data-reader-collapse]");
    if (collapse && !event.defaultPrevented && event.button === 0) {
      const block = collapse.closest<HTMLDetailsElement>("details[open]");
      if (!block || block.id !== collapse.getAttribute("aria-controls")) return;
      event.preventDefault();
      // The footer disappears on close. Return to this block's own opener,
      // using the reader's toolbar offset and normal disclosure transaction.
      const returnToSummary = (owner: HTMLElement | null) => {
        const opener = owner?.querySelector<HTMLElement>(":scope > summary");
        if (!opener?.isConnected) return;
        opener.focus({ preventScroll: true });
        void navigateToReadingTarget(collapse.dataset.readerCollapse || opener);
      };
      const changing = setReadingDisclosure(block, false);
      if (changing) {
        void changing.then(returnToSummary).catch((error) => {
          if (error?.name !== "AbortError") console.error("[reader disclosure]", error);
        });
      } else {
        block.open = false;
        returnToSummary(block);
      }
      return;
    }
    const summary = origin?.closest<HTMLElement>("summary.reader-block-toggle"),
      disclosure = summary?.parentElement;
    if (
      !event.defaultPrevented &&
      event.button === 0 &&
      disclosure instanceof HTMLDetailsElement &&
      !origin?.closest("a[href],button,input,select,textarea")
    ) {
      // The outer code/DSL disclosure has the same reader transaction as
      // Context cards and toolbar controls. Native toggle would first expose
      // an empty virtual body and only then start asynchronous preparation.
      const changing = setReadingDisclosure(disclosure, !disclosure.open);
      if (changing) {
        event.preventDefault();
        void changing.catch((error) => {
          if (error?.name !== "AbortError") console.error("[reader disclosure]", error);
        });
        return;
      }
    }
    const button = origin?.closest<HTMLButtonElement>("[data-section-toggle]");
    if (button) {
      const id = button.getAttribute("aria-controls")!,
        body = document.getElementById(id);
      event.preventDefault();
      if (body && !body.hidden && body.contains(document.activeElement)) {
        document
          .querySelector<HTMLButtonElement>(
            `.content [data-section-toggle="${CSS.escape(body.dataset.sectionBody!)}"]`,
          )
          ?.focus({ preventScroll: true });
      }
      // The stable control survives virtual retirement of its body. Its
      // logical address still opens the same bounded disclosure transaction.
      const changing = setReadingDisclosure(
        body ?? id,
        body ? body.hidden : button.getAttribute("aria-expanded") !== "true",
      );
      if (changing) {
        void changing.catch((error) => {
          if (error?.name !== "AbortError") console.error("[reader disclosure]", error);
        });
        return;
      }
      if (!body) return;
      preserveReadingPosition(() => {
        setPresent(body, body.hidden, { from: "none" });
        sync(body);
        changed(body);
      });
      return;
    }
    const link = origin?.closest<HTMLAnchorElement>("a[href]");
    if (
      !link ||
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    const url = new URL(link.href, location.href);
    if (
      url.pathname !== location.pathname ||
      url.origin !== location.origin ||
      url.search !== location.search ||
      !url.hash
    )
      return;
    let id: string;
    try {
      id = decodeURIComponent(url.hash.slice(1));
    } catch {
      return;
    }
    const target = document.getElementById(id);
    if (target && !target.closest(".content")) return;
    if (!target && !preparation.revealOwner && !preparation.revealWindow) return;
    event.preventDefault();
    if (location.hash !== url.hash) readerHistory("push", url.hash);
    void navigateToReadingTarget(target ?? id, { focus: true });
  });
}
