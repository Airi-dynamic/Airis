import { logicalDocumentFromPage, type LogicalDocumentInterval } from "../logical-document";
import { logicalOwnerStates, liveLogicalElement } from "./logical-owner-state";
import { logicalNativeState, nativeFoldSelector, type NativeFold } from "./logical-native-state";

export type LogicalOwnerState = { hidden: boolean; folded: boolean };
export type LogicalOwnerFlowSpan = { key: string; count: number; from?: number };
export type LogicalOwnerFoldProof = {
  complete: boolean;
  controls: { key: string; hidden: boolean; open?: boolean; summary?: true; foldHidden?: true }[];
};
export type CompiledOwnerBaseline = {
  root: string;
  owns: (id: string) => boolean;
  projected?: (id: string) => boolean;
  includeFolded?: boolean;
};
import type { LogicalSectionState } from "./logical-section-state";
export type LogicalTextState = {
  hiddenEnd(from: number, signal: AbortSignal): Promise<number | null>;
  retain?(ranges: LogicalDocumentInterval[], signal: AbortSignal): Promise<LogicalDocumentInterval[]>;
  apply(root: HTMLElement, signal: AbortSignal): Promise<void>;
};
export type LogicalOwnerStateReader = (
  owners: Map<string, boolean>,
  proofs?: ReadonlyMap<string, LogicalOwnerFoldProof>,
  flows?: ReadonlyMap<string, LogicalOwnerFlowSpan>,
) => Promise<Map<string, LogicalOwnerState>>;
type Reader = {
  root: string;
  sections: () => LogicalSectionState;
  openStates?: (signal: AbortSignal, baseline?: CompiledOwnerBaseline) => Promise<LogicalOwnerStateReader>;
  states: (
    owners: Map<string, boolean>,
    signal: AbortSignal,
    baseline?: CompiledOwnerBaseline,
    proofs?: ReadonlyMap<string, LogicalOwnerFoldProof>,
  ) => Promise<Map<string, LogicalOwnerState>>;
  apply: (root: HTMLElement, signal: AbortSignal) => Promise<void>;
  sources?: (key: string, visible: boolean, signal: AbortSignal) => Promise<void>;
  text: (generation: string, signal: AbortSignal) => Promise<LogicalTextState>;
};
let reader: Reader | undefined;
export const logicalSectionState = () => reader?.sections();

export function configureLogicalReadingState(next: Reader, signal: AbortSignal): void {
  signal.throwIfAborted();
  reader = next;
  signal.addEventListener(
    "abort",
    () => {
      if (reader === next) reader = undefined;
    },
    { once: true },
  );
}
export async function readLogicalReadingStates(
  owners: Map<string, boolean>,
  signal: AbortSignal,
  baseline?: CompiledOwnerBaseline,
  proofs?: ReadonlyMap<string, LogicalOwnerFoldProof>,
) {
  const source = logicalDocumentFromPage();
  if (source && reader?.root === source.manifest.root) return reader.states(owners, signal, baseline, proofs);
  if (source?.manifest.nativeWindow === 1) {
    const state = logicalNativeState(source);
    return logicalOwnerStates(source, owners, signal, { live: true, read: state.read });
  }
}
export async function applyLogicalReadingState(root: HTMLElement, signal: AbortSignal) {
  const source = logicalDocumentFromPage();
  if (source && reader?.root === source.manifest.root) return reader.apply(root, signal);
  if (source?.manifest.nativeWindow !== 1) return;
  const controls = [root, ...root.querySelectorAll<HTMLElement>(nativeFoldSelector)].filter((node) =>
    node.matches(nativeFoldSelector),
  );
  const values = await logicalNativeState(source).read(
    controls.flatMap((node) => (node.dataset.logicalNode ? [node.dataset.logicalNode] : [])),
    signal,
  );
  for (const node of controls) {
    signal.throwIfAborted();
    const live = liveLogicalElement(
      { key: node.dataset.logicalNode ?? "", tag: node.localName },
      [...node.attributes].map((a) => ({ name: a.name, value: a.value })),
    );
    const saved = values.get(node.dataset.logicalNode ?? "") as NativeFold | undefined;
    if (!live && !saved) continue;
    node.hidden = live?.hidden ?? saved!.hidden;
    if (node instanceof HTMLDetailsElement) {
      const open = live instanceof HTMLDetailsElement ? live.open : saved?.open;
      if (open !== undefined) node.open = open;
    }
  }
}

/** Native providers capture one immutable snapshot for a streamed query.
 * Older providers retain their direct lookup contract until migrated. */
export async function openLogicalReadingStates(
  signal: AbortSignal,
  baseline?: CompiledOwnerBaseline,
): Promise<LogicalOwnerStateReader | undefined> {
  const source = logicalDocumentFromPage(),
    current = reader;
  if (source && current?.root === source.manifest.root)
    return current.openStates
      ? current.openStates(signal, baseline)
      : (owners, proofs) => current.states(owners, signal, baseline, proofs);
  if (source?.manifest.nativeWindow === 1) {
    const state = logicalNativeState(source);
    return (owners) => logicalOwnerStates(source, owners, signal, { live: true, read: state.read });
  }
}
export function readLogicalTextState(generation: string, signal: AbortSignal) {
  return reader?.text(generation, signal);
}

export function changeLogicalStructureSources(key: string, visible: boolean, signal: AbortSignal) {
  return reader?.sources?.(key, visible, signal);
}
