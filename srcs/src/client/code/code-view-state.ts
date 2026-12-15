import { logicalDocumentFromPage } from "../logical/logical-document";
import { logicalNodeAddress } from "../../shared/logical/logical-document.mjs";
import {
  logicalComponentState,
  observeLogicalComponentSnapshots,
} from "../logical/state/logical-component-state";
import type { LogicalComponentState } from "../logical/state/logical-component-state";
import { wrapCodeProjection } from "./code-projection.mjs";
import { readArticleViewport } from "../reading/layout/reader-geometry";
import { activeReadingSurface } from "../reader/reader-surface";

type CodeView = { left: number; mode?: "unified" | "split" };
export const reviewDiffNarrow = "(max-width: 720px)";
const selector = "pre[data-logical-node],[data-review-diff][data-logical-node]";
const surfaces = "pre,[data-review-diff]";
const address = (host: HTMLElement) => logicalNodeAddress("code-view", host.dataset.logicalNode!);
const lifetime = new AbortController();
// Direct native shards keep their stable shell while their code DOM leaves
// the viewport. Store only the same view scalars as the logical state path.
// App restoration and the lazy editor publisher are independent bundles.
const SHARD_VIEWS = Symbol.for("airi.code-shard-views");
type ShardOwner = HTMLElement & {
  [SHARD_VIEWS]?: { digest: string; views: Map<string, CodeView> };
};
const shardSlots = new WeakMap<HTMLElement, { owner: ShardOwner; digest: string; key: string }>();
function shardSlot(host: HTMLElement) {
  const owner = host.closest<ShardOwner>("[data-shard]");
  if (!owner) return;
  const digest = owner.dataset.shardDigest ?? "",
    saved = shardSlots.get(host);
  if (saved?.owner === owner && saved.digest === digest) return saved;
  const hosts = [
      ...(owner.matches(surfaces) ? [owner] : []),
      ...owner.querySelectorAll<HTMLElement>(surfaces),
    ],
    slot = { owner, digest, key: host.id || String(hosts.indexOf(host)) };
  shardSlots.set(host, slot);
  return slot;
}
function restoreCodeView(host: HTMLElement, value: CodeView) {
  const pre = host.matches("pre");
  // Reparenting an initialized scrollport can reset its camera. Complete the
  // shared projection wrapper before restoring the native scroll position.
  if (pre) wrapCodeProjection(host);
  if (value.mode && host.matches("[data-review-diff]")) host.dataset.diffModeChoice = value.mode;
  applyCodeView(host, value.left, value.mode);
  if (pre) host.scrollLeft = value.left;
  else for (const cell of host.querySelectorAll<HTMLElement>(".rd-cell > code")) cell.scrollLeft = value.left;
}

function reviewModeChoice(host: HTMLElement): CodeView["mode"] {
  const mode = host.dataset.diffModeChoice;
  return mode === "unified" || mode === "split" ? mode : undefined;
}

export function reviewDiffMode(host: HTMLElement, narrow: boolean): NonNullable<CodeView["mode"]> {
  if (host.hasAttribute("data-source-only")) return "unified";
  return reviewModeChoice(host) ?? (narrow ? "unified" : "split");
}
const pending = new WeakMap<
  HTMLElement,
  { value: CodeView; writing: boolean; saved?: CodeView; reflow: boolean }
>();

/** The article's native excerpt and its optional editor share one local
 * scroll window. The frame is presentation geometry, not saved code state. */
export function layoutArticleCodeViewport(
  host: HTMLElement,
  preparation?: { root: HTMLElement; live: HTMLElement },
): boolean | undefined {
  if (host.closest("[data-review-diff],[data-diagram],[data-figure],[data-reader-code-exclude]")) return;
  const bounds = readArticleViewport();
  if (!bounds) return;
  const frame = wrapCodeProjection(host);
  let left = frame.getBoundingClientRect().left;
  if (preparation?.root.contains(frame))
    left += preparation.live.getBoundingClientRect().left - preparation.root.getBoundingClientRect().left;
  const width = `${Math.max(0, bounds.right - left)}px`;
  if (frame.style.maxWidth === width) return false;
  frame.style.maxWidth = width;
  return true;
}

export function applyCodeView(host: HTMLElement, left: number, mode?: CodeView["mode"]): void {
  host.dataset.codeScrollLeft = String(left);
  host.style.setProperty("--code-scroll-left", `${left}px`);
  if (mode && host.matches("[data-review-diff]")) {
    host.dataset.mode = mode;
    const toggle = host.querySelector<HTMLElement>("[data-diff-mode]");
    if (toggle) toggle.textContent = mode === "unified" ? "双栏视图" : "统一视图";
  }
}

/** DOM cloning and SVG serialization drop native scroll positions. Apply the
 * saved offset once on the inert copy; ordinary measuring trees still scroll
 * their real <pre> and must never receive this extra translation. */
export function projectCodeViews(root: HTMLElement): void {
  for (const host of [
    ...(root.matches("[data-code-scroll-left]") ? [root] : []),
    ...root.querySelectorAll<HTMLElement>("[data-code-scroll-left]"),
  ]) {
    host.dataset.codeViewProjection = "";
    host.scrollLeft = 0;
    for (const cell of host.querySelectorAll<HTMLElement>(".rd-cell > code")) cell.scrollLeft = 0;
  }
}

/** Reconstruct an inert shard without mounting its native scrollports. */
export function projectStoredShardCodeViews(owner: HTMLElement, mirror: HTMLElement) {
  const saved = (owner as ShardOwner)[SHARD_VIEWS];
  if (!saved || saved.digest !== (owner.dataset.shardDigest ?? "")) return;
  const hosts = [
    ...(mirror.matches(surfaces) ? [mirror] : []),
    ...mirror.querySelectorAll<HTMLElement>(surfaces),
  ];
  for (const [index, host] of hosts.entries()) {
    const view = saved.views.get(host.id || String(index));
    if (view) {
      const mode = host.matches("[data-review-diff]")
        ? (view.mode ?? reviewDiffMode(host, matchMedia(reviewDiffNarrow).matches))
        : undefined;
      applyCodeView(host, view.left, mode);
    }
  }
  projectCodeViews(mirror);
}

/** Monaco's scroll position is not the hidden <pre>'s DOM scrollLeft. Publish
 * that scalar through the same paged state owner as figure cameras. Keep only
 * the latest input while a write is pending, rather than queuing pan frames.
 * The result reports an accepted state change, including a coalesced write. */
export function publishCodeView(host: HTMLElement, left: number, reflow = false): boolean {
  if (!Number.isFinite(left) || left < 0) return false;
  // Losing a native scroll extent while folded or in the source workspace is
  // not a new code camera. CSS hiding of Monaco's underlying pre is unrelated.
  if (!host.isConnected || activeReadingSurface() !== "document") return false;
  for (let node: HTMLElement | null = host; node; node = node.parentElement) {
    if (node.hidden) return false;
    if (
      node instanceof HTMLDetailsElement &&
      !node.open &&
      !node.querySelector(":scope > summary")?.contains(host)
    )
      return false;
  }
  const mode = reviewModeChoice(host),
    slot = shardSlot(host),
    savedShard = slot?.owner[SHARD_VIEWS],
    previous =
      pending.get(host)?.value ??
      (slot && savedShard?.digest === slot.digest ? savedShard.views.get(slot.key) : undefined);
  if (!reflow && previous?.left === left && previous.mode === mode) return false;
  if (!reflow && !previous && !mode && (Number(host.dataset.codeScrollLeft) || 0) === left) return false;
  applyCodeView(host, left);
  const source = logicalDocumentFromPage();
  if (!source || !host.matches(selector)) {
    if (slot) {
      let saved = savedShard;
      if (!saved || saved.digest !== slot.digest) {
        saved = { digest: slot.digest, views: new Map() };
        slot.owner[SHARD_VIEWS] = saved;
      }
      saved.views.set(slot.key, { left, ...(mode ? { mode } : {}) });
    }
    return true;
  }
  const state = logicalComponentState(source);
  let entry = pending.get(host);
  if (!entry)
    pending.set(
      host,
      (entry = { value: { left, ...(mode ? { mode } : {}) }, writing: false, reflow: false }),
    );
  entry.value = { left, ...(mode ? { mode } : {}) };
  entry.reflow ||= reflow;
  if (entry.writing) return true;
  entry.writing = true;
  const current = entry;
  void (async () => {
    while (current.saved !== current.value) {
      const value = current.value,
        reflow = current.reflow;
      current.reflow = false;
      if (reflow && source.manifest.nativeWindow)
        await state.present!(address(host), value, host.dataset.logicalNode!, lifetime.signal, {
          input: "unchanged",
        });
      else await state.edit(address(host), value);
      current.saved = value;
    }
  })()
    .catch((error) => dispatchEvent(new CustomEvent("airi:reading-state-error", { detail: error })))
    .finally(() => (current.writing = false));
  return true;
}

export async function restoreCodeViews(
  root: HTMLElement,
  read: LogicalComponentState["read"],
  signal: AbortSignal,
): Promise<void> {
  const hosts = [...(root.matches(selector) ? [root] : []), ...root.querySelectorAll<HTMLElement>(selector)];
  if (!hosts.length) return;
  const values = await read(hosts.map(address), signal);
  signal.throwIfAborted();
  for (const host of hosts) {
    const value = values.get(address(host)) as CodeView | undefined;
    if (!value || !Number.isFinite(value.left) || value.left < 0) continue;
    restoreCodeView(host, value);
  }
}

export function initCodeViews(): void {
  const signal = lifetime.signal;
  document.addEventListener(
    "airi:content-materialized",
    (event) => {
      const root = (event as CustomEvent<{ root?: Element }>).detail?.root;
      if (!(root instanceof Element)) return;
      for (const host of [
        ...(root.matches(surfaces) ? [root as HTMLElement] : []),
        ...root.querySelectorAll<HTMLElement>(surfaces),
      ]) {
        const slot = shardSlot(host),
          saved = slot?.owner[SHARD_VIEWS];
        if (!slot || saved?.digest !== slot.digest) continue;
        const value = saved.views.get(slot.key);
        if (value) restoreCodeView(host, value);
      }
    },
    { capture: true, signal },
  );
  addEventListener(
    "pagehide",
    (event) => {
      if (!(event as PageTransitionEvent).persisted) lifetime.abort();
    },
    { signal },
  );
  addEventListener(
    "scroll",
    (event) => {
      const target = event.target;
      if (
        !(target instanceof HTMLElement) ||
        !target.closest("article") ||
        target.hasAttribute("data-code-active")
      )
        return;
      if (!target.matches("pre")) return;
      const host = target;
      if (!publishCodeView(host, target.scrollLeft)) return;
      dispatchEvent(new CustomEvent("airi:presentation-commit", { detail: { root: host, kind: "view" } }));
    },
    { capture: true, passive: true, signal },
  );
  observeLogicalComponentSnapshots((root) => {
    if (logicalDocumentFromPage()?.manifest.root !== root) return [];
    return [
      ...document.querySelectorAll<HTMLElement>("article [data-code-scroll-left][data-logical-node]"),
    ].map((host): [string, CodeView] => {
      const mode = reviewModeChoice(host);
      return [address(host), { left: Number(host.dataset.codeScrollLeft), ...(mode ? { mode } : {}) }];
    });
  }, signal);
}

/** Bind already-mounted excerpts only. The native mirror contains the same
 * immutable code; its CSS translates that ink inside its existing clip. */
export function captureCodeViewProjection(source: HTMLElement) {
  const hosts = [
    ...(source.matches(surfaces) ? [source] : []),
    ...source.querySelectorAll<HTMLElement>(surfaces),
  ];
  return (target: HTMLElement, flowChanged?: () => void) => {
    const mirrors = [
      ...(target.matches(surfaces) ? [target] : []),
      ...target.querySelectorAll<HTMLElement>(surfaces),
    ];
    return (changed?: HTMLElement) => {
      if (changed && !hosts.includes(changed)) return false;
      let valid = true;
      for (const [index, host] of hosts.entries()) {
        if (changed && host !== changed) continue;
        const mirror =
          mirrors.find((node) =>
            host.dataset.logicalNode
              ? node.dataset.logicalNode === host.dataset.logicalNode
              : host.id && (node.dataset.minimapOriginId ?? node.id) === host.id,
          ) ??
          (!host.dataset.logicalNode && !host.id && hosts.length === mirrors.length
            ? mirrors[index]
            : undefined);
        if (!mirror || !host.isConnected || !source.contains(host)) {
          valid = false;
          continue;
        }
        const left = host.dataset.codeScrollLeft,
          mode = host.matches("[data-review-diff]") ? (host.dataset.mode as CodeView["mode"]) : undefined;
        if (host.matches("pre")) {
          const frame = host.parentElement,
            copy = mirror.parentElement;
          if (
            frame?.classList.contains("airi-code-frame") &&
            copy?.classList.contains("airi-code-frame") &&
            copy.style.maxWidth !== frame.style.maxWidth
          ) {
            copy.style.maxWidth = frame.style.maxWidth;
            flowChanged?.();
          }
        }
        if (mode && mirror.dataset.mode !== mode) flowChanged?.();
        applyCodeView(mirror, left === undefined ? host.scrollLeft : Number(left), mode);
        projectCodeViews(mirror);
      }
      return valid;
    };
  };
}
