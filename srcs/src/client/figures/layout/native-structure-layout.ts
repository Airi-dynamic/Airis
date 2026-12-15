import type { LogicalDocument } from "../../logical/logical-document";
import {
  nativeLayoutCssIdentity,
  nativeLayoutIdentity,
  type NativeLayoutOptions,
} from "../measurement/native-layout-identity";
import { prepareNativeTimelineLayouts } from "./native-timeline-layout";
import { prepareNativeMatrixLayouts } from "./native-matrix-layout";
import { prepareNativeTreeLayouts } from "./native-tree-layout";
import { preparedTimelineLayoutIdentity } from "./timeline-layout-summary";
import { preparedMatrixLayout } from "./matrix-layout-summary";
import { preparedTreeLayout } from "./tree-layout-summary";
import { prepareNativeByteTableLayouts } from "./native-byte-table-layout";
import { preparedByteTableLayout } from "./byte-table-layout-summary";

const participants = [
  {
    kind: "timeline",
    selector: '.timeline[data-native-structure="timeline"]',
    available: (block: HTMLElement) => block.querySelector<HTMLElement>(".tl-scroll")?.clientWidth ?? 0,
    identity: preparedTimelineLayoutIdentity,
  },
  {
    kind: "matrix",
    selector: '.matrix[data-native-structure="matrix"]',
    available: (block: HTMLElement) => block.querySelector<HTMLElement>(".mx-scroll")?.clientWidth ?? 0,
    identity: (block: HTMLElement) => preparedMatrixLayout(block)?.identity,
  },
  {
    kind: "filetree",
    selector: '.filetree[data-native-structure="filetree"]',
    available: (block: HTMLElement) => block.querySelector<HTMLElement>(".xt-scroll")?.clientWidth ?? 0,
    identity: (block: HTMLElement) => preparedTreeLayout(block)?.identity,
  },
  {
    kind: "byte-table",
    selector: '.bytelayout[data-native-structure="bytelayout"] .bl-group .bl-table',
    available: (table: HTMLElement) => table.closest<HTMLElement>(".bl-layout-scroll")?.clientWidth ?? 0,
    identity: (table: HTMLElement) => preparedByteTableLayout(table)?.identity,
  },
];

/** Reading and native pixel providers can prepare the same accepted partial
 * DOM through this entry. The caller owns its transaction, fonts and release. */
export async function prepareNativeStructureLayouts(
  root: HTMLElement,
  source: LogicalDocument,
  signal: AbortSignal,
  options: NativeLayoutOptions,
) {
  for (;;) {
    signal.throwIfAborted();
    await prepareNativeTimelineLayouts(root, source, signal, options);
    await prepareNativeMatrixLayouts(root, source, signal, options);
    await prepareNativeTreeLayouts(root, source, signal, options);
    await prepareNativeByteTableLayouts(root, source, signal, options);
    const css = nativeLayoutCssIdentity(),
      revision = options.fontRevision();
    let complete = true;
    // A later participant may load fonts used by an earlier one. Inspect each
    // immutable receipt, rather than stamping the last font epoch on the
    // entire batch and accidentally accepting the earlier stale summary.
    for (const participant of participants)
      for (const block of [
        ...(root.matches(participant.selector) ? [root] : []),
        ...root.querySelectorAll<HTMLElement>(participant.selector),
      ]) {
        const identity = participant.identity(block);
        if (!identity) continue; // Complete small recipes use native local layout.
        const available = participant.available(block);
        if (!available) continue; // A folded owner has no active native layout to settle.
        if (
          identity !==
          nativeLayoutIdentity(
            participant.kind,
            source.manifest.root,
            block,
            available,
            options,
            css,
            revision,
          )
        )
          complete = false;
      }
    if (complete) return;
  }
}
