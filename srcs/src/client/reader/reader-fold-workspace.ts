import { notifyReaderLayout } from "../reading/layout/reader-geometry.ts";
import { isMountedFoldToggle } from "../reading/windows/shard-fold-state";
import type { ReaderPosition } from "./reader-workspace";
import { portableIndexCodec } from "../../shared/search/index-codec.mjs";
import type { LogicalStateStore } from "../logical/state/logical-state-store";
export type ReaderFoldDestination = { owner: string; screenOffset: number; reading?: ReaderPosition };
export type ReaderFoldWorkspace = {
  project?(mirror: HTMLElement): void;
  snapshot(): unknown;
  accepts?(value: unknown): boolean;
  restore(
    value: unknown,
    signal?: AbortSignal,
    destination?: ReaderFoldDestination,
  ): void | { placed: boolean } | Promise<void | { placed: boolean }>;
};

type Fold = { owner: string; path: number[]; label: string; kind: "details" | "context"; open: boolean };
type LogicalCheckpoint = Record<string, unknown> & {
  kind: "logical-folds";
  namespace: string;
  reference: string | null;
  directFolds?: unknown;
};
const selector = "details,[data-context-body]";
const key = (fold: Omit<Fold, "open">) => JSON.stringify([fold.owner, fold.path, fold.kind, fold.label]);
function identity(node: HTMLElement): Omit<Fold, "open"> | undefined {
  const owner = node.id ? node : node.parentElement?.closest<HTMLElement>("[id]");
  if (!owner?.closest(".content")) return;
  const path: number[] = [];
  for (let current = node; current !== owner && current.parentElement; current = current.parentElement)
    path.unshift(Array.prototype.indexOf.call(current.parentElement.children, current));
  const kind = node instanceof HTMLDetailsElement ? "details" : "context";
  const label = kind === "details" ? (node.querySelector(":scope > summary")?.textContent ?? "") : "";
  // An ambiguous or oversized identity is left at its authored default.
  if (label.length > 2048) return;
  return { owner: owner.id, path, kind, label };
}
const isOpen = (node: HTMLElement) => (node instanceof HTMLDetailsElement ? node.open : !node.hidden);
const defaults = new WeakMap<HTMLElement, boolean>();
export function readerFoldDiffersFromDefault(node: HTMLElement): boolean {
  return defaults.has(node) && defaults.get(node) !== isOpen(node);
}
function setOpen(node: HTMLElement, open: boolean, notify = true) {
  if (node instanceof HTMLDetailsElement) node.open = open;
  else {
    node.hidden = !open;
    for (const button of node.closest(".context-host")?.querySelectorAll("[data-context-collapse]") ?? [])
      if (button.getAttribute("aria-controls") === node.id)
        button.setAttribute("aria-expanded", String(open));
    if (notify)
      dispatchEvent(new CustomEvent("airi:context-visibility", { detail: { body: node, expanded: open } }));
  }
}

/** Remember only changed disclosures. Scroll snapshots never traverse a page,
 * and offscreen shards receive their state only when they materialize. */
export function createReaderFoldWorkspace(): ReaderFoldWorkspace {
  const changes = new Map<string, Fold>();
  let applying = false,
    checkpoint: LogicalCheckpoint | undefined,
    state: Promise<LogicalStateStore> | undefined,
    restoring = new AbortController();
  const lifetime = new AbortController();
  addEventListener("pagehide", (event) => {
    if (!(event as PageTransitionEvent).persisted) lifetime.abort();
  });
  const nodes = (root: Element) => {
    const mounted = [
      ...(root.matches(selector) ? [root as HTMLElement] : []),
      ...root.querySelectorAll<HTMLElement>(selector),
    ];
    for (let parent = root.parentElement; parent?.closest(".content"); parent = parent.parentElement)
      if (parent.matches(selector)) mounted.unshift(parent);
    return mounted;
  };
  const apply = (node: HTMLElement) => {
    if (!defaults.has(node)) defaults.set(node, isOpen(node));
    const id = identity(node),
      saved = id && changes.get(key(id));
    if (!saved || saved.open === isOpen(node)) return;
    setOpen(node, saved.open);
  };
  const remember = (node: HTMLElement) => {
    if (applying || !defaults.has(node)) return;
    const id = identity(node);
    if (!id) return;
    const value = { ...id, open: isOpen(node) },
      address = key(value);
    if (!checkpoint && value.open === defaults.get(node)) {
      if (!changes.delete(address)) return;
    } else {
      if (changes.get(address)?.open === value.open) return;
      changes.set(address, value);
    }
    dispatchEvent(new Event("airi:workspace-changed"));
  };
  const article = document.querySelector(".content");
  if (article) for (const node of nodes(article)) defaults.set(node, isOpen(node));
  const restoreNamed = async (mounted: HTMLElement[], signal?: AbortSignal) => {
    const saved = checkpoint;
    if (!saved?.reference) return false;
    const pending = mounted.flatMap((node) => {
      const id = identity(node),
        name = node.id;
      // Unnamed logical children depend on the former lowering, not this
      // native DOM's child ordinals. Keep their checkpoint without guessing.
      return id && name && !changes.has(key(id))
        ? [{ node, id, address: portableIndexCodec.digest(JSON.stringify(["named", name, node.localName])) }]
        : [];
    });
    if (!pending.length) return false;
    const lease = AbortSignal.any([lifetime.signal, restoring.signal, ...(signal ? [signal] : [])]);
    const store = await (state ??= import("../logical/state/logical-state-store").then(
        ({ LogicalStateStore }) => new LogicalStateStore(saved.namespace),
      )),
      values = await store.read(
        pending.map(({ address }) => address),
        lease,
        saved.reference,
      );
    lease.throwIfAborted();
    if (checkpoint !== saved) return false;
    let changed = false;
    applying = true;
    try {
      for (const { node, id, address } of pending) {
        if (!node.isConnected || changes.has(key(id))) continue;
        const value = values.get(address) as
          { hidden?: boolean; open?: boolean; sources?: boolean } | undefined;
        if (!value || value.sources !== undefined || typeof value.hidden !== "boolean") continue;
        const open = id.kind === "details" ? value.open : !value.hidden;
        if (typeof open !== "boolean") continue;
        const fold: Fold = { ...id, open };
        changes.set(key(fold), fold);
        if (isOpen(node) !== fold.open) {
          setOpen(node, fold.open);
          changed = true;
        }
      }
    } finally {
      applying = false;
    }
    return changed;
  };
  document.addEventListener(
    "toggle",
    (event) => {
      if (event.target instanceof HTMLDetailsElement && !isMountedFoldToggle(event)) remember(event.target);
    },
    true,
  );
  addEventListener("airi:context-visibility", (event) => {
    const body = (event as CustomEvent).detail?.body;
    if (body instanceof HTMLElement) remember(body);
  });
  document.addEventListener(
    "airi:content-materialized",
    (event) => {
      const root = (event as CustomEvent).detail?.root;
      if (!(root instanceof Element)) return;
      const mounted = nodes(root);
      applying = true;
      try {
        for (const node of mounted) apply(node);
      } finally {
        applying = false;
      }
      void restoreNamed(mounted).then(
        (changed) => {
          if (changed) notifyReaderLayout("workspace-folds");
        },
        (error) => {
          if (error?.name !== "AbortError") console.error("[reader fold restore]", error);
        },
      );
    },
    true,
  );
  return {
    project(mirror) {
      if (!changes.size) return;
      for (const node of mirror.querySelectorAll<HTMLElement>(selector)) {
        const id = identity(node);
        const saved = id && changes.get(key(id));
        if (saved && saved.open !== isOpen(node)) setOpen(node, saved.open, false);
      }
    },
    snapshot: () =>
      checkpoint ? { ...checkpoint, directFolds: [...changes.values()] } : [...changes.values()],
    async restore(value: unknown, signal?: AbortSignal, destination?: ReaderFoldDestination) {
      restoring.abort();
      restoring = new AbortController();
      state = undefined;
      applying = true;
      try {
        for (const fold of changes.values()) {
          const owner = document.getElementById(fold.owner);
          const node = fold.path.reduce<Element | null>(
            (parent, index) => parent?.children[index] ?? null,
            owner,
          );
          const id = node instanceof HTMLElement && identity(node);
          if (node instanceof HTMLElement && id && key(id) === key(fold)) {
            const original = defaults.get(node);
            if (original !== undefined) setOpen(node, original);
          }
        }
        changes.clear();
        const saved = value as Partial<LogicalCheckpoint> | undefined;
        checkpoint =
          saved?.kind === "logical-folds" &&
          typeof saved.namespace === "string" &&
          (saved.reference === null || typeof saved.reference === "string")
            ? (saved as LogicalCheckpoint)
            : undefined;
        const direct = checkpoint?.directFolds ?? value;
        for (const fold of Array.isArray(direct) ? direct : []) {
          if (
            fold &&
            typeof fold.owner === "string" &&
            typeof fold.label === "string" &&
            fold.label.length <= 2048 &&
            (fold.kind === "details" || fold.kind === "context") &&
            typeof fold.open === "boolean" &&
            Array.isArray(fold.path) &&
            fold.path.length <= 128 &&
            fold.path.every((i: unknown) => Number.isInteger(i) && Number(i) >= 0)
          )
            changes.set(key(fold), fold);
        }
        for (const fold of changes.values()) {
          const owner = document.getElementById(fold.owner);
          const node = fold.path.reduce<Element | null>(
            (parent, index) => parent?.children[index] ?? null,
            owner,
          );
          if (node instanceof HTMLElement && node.matches(selector)) apply(node);
        }
      } finally {
        applying = false;
      }
      if (article && checkpoint) {
        const arrived = destination && document.getElementById(destination.owner),
          sharded = !!article.querySelector("[data-shard]");
        await restoreNamed(
          nodes(article).filter(
            (node) => !sharded || node.closest("[data-shard]") || (arrived && node.contains(arrived)),
          ),
          signal,
        );
      }
      notifyReaderLayout("workspace-folds");
    },
  };
}
