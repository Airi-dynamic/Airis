import type { LogicalDocument, LogicalDocumentNode } from "../logical-document";
import { LogicalRange, type LogicalRangePage, type LogicalRangeRef } from "../logical-range";
import { uniformLogicalUnitWriter } from "../logical-range-build";
import {
  LogicalStateWorkspace,
  readLogicalStatePage,
  withLogicalStatePages,
  type LogicalStateView,
} from "../state/logical-state-store";
import { maskLogicalRangeBatch } from "../../../shared/logical/logical-range.mjs";
import { isBaselineDiagramView } from "../../diagram/scene/diagram-view-state";
import { logicalMapStateOwner } from "./logical-map-state-owner";

/** The mask describes current deviations from authored pixels, not a history
 * of invalidations. Reopening a parent cannot erase a nested owner's choice;
 * returning every owner to its authored state produces the empty mask again. */
export async function buildLogicalMapAppearance(
  source: LogicalDocument,
  state: LogicalStateView,
  signal: AbortSignal,
  { owners = [], unknown = false }: { owners?: Iterable<string>; unknown?: boolean } = {},
): Promise<LogicalRange<null>> {
  const count = source.layout!.root.count,
    changes = new LogicalStateWorkspace(undefined, { memoryBytes: 64 * 1024 });
  const attributes = (node: LogicalDocumentNode) => source.attributes(node, signal);
  const addOwner = async (node: LogicalDocumentNode) => {
    let affected = node;
    // These are real enclosing paint contexts. Context controls live outside
    // their body, and source shells paint borders/backgrounds across its height.
    // Include the enclosing shell, rather than trusting equal child heights.
    for await (const ancestor of source.ancestors(node, signal)) {
      const attrs = await attributes(ancestor),
        classes = attrs.find((row) => row.name === "class")?.value.split(/\s+/u) ?? [];
      if (
        ancestor.presentation?.mount === "component" ||
        ancestor.tag === "details" ||
        attrs.some((row) => row.name === "style") ||
        classes.some((name) =>
          [
            "context-host",
            "source-context",
            "section-context",
            "reader-block-shell",
            "section-head",
          ].includes(name),
        )
      )
        affected = ancestor;
    }
    const position = await source.position(affected, signal);
    if (position.to <= position.from) return;
    const first = await source.layout!.locate(position.from, signal),
      last = await source.layout!.locate(position.to - 1, signal);
    await changes.put([first.ordinal, last.ordinal + 1], null, signal);
  };
  const namedOwner = async (key: string): Promise<LogicalDocumentNode | null> => {
    if (/^[a-f0-9]{64}$/u.test(key)) return source.node(key, signal);
    return source.resolve(key, signal);
  };
  try {
    if (!unknown)
      for (const key of owners) {
        const node = await namedOwner(key);
        if (!node) {
          unknown = true;
          break;
        }
        await addOwner(node);
      }
    if (!unknown)
      for await (const { key, after: value } of state.changes(undefined, signal)) {
        signal.throwIfAborted();
        const choiceOwner = logicalMapStateOwner(key);
        if (!choiceOwner) {
          unknown = true;
          break;
        }
        if (choiceOwner.kind === "fold") {
          const node = await source.node(key, signal),
            attrs = await attributes(node),
            has = (name: string) => attrs.some((row) => row.name === name),
            fold = value as { hidden?: boolean; open?: boolean; sources?: boolean };
          if (
            Boolean(fold.hidden) === has("hidden") &&
            (node.tag !== "details" || (fold.open ?? has("open")) === has("open")) &&
            !fold.sources
          )
            continue;
          await addOwner(node);
          continue;
        }
        if (isBaselineDiagramView(key, value)) continue;
        const { kind } = choiceOwner;
        // This is a derived graph-input generation. Its actual disclosures
        // have their own node choices above; it is not an authored view choice.
        if (kind === "component-input") continue;
        const choice = value as Record<string, unknown>;
        if (
          (kind === "code-view" && choice.left === 0) ||
          (kind === "analytic-view" &&
            choice.mode === "readable" &&
            choice.scale === 1 &&
            choice.left === 0 &&
            choice.top === 0 &&
            !choice.focus) ||
          (kind === "gantt-presentation" &&
            choice.version === 1 &&
            !choice.dependencies &&
            !choice.closed &&
            choice.from === undefined &&
            choice.to === undefined &&
            choice.cursor === undefined &&
            choice.selected === undefined)
        )
          continue;
        const node = await namedOwner(choiceOwner.owner);
        if (!node) {
          unknown = true;
          break;
        }
        await addOwner(node);
      }
    const root = await withLogicalStatePages(
      signal,
      async (pages) => {
        const uniform = uniformLogicalUnitWriter((page) => pages.write(page), signal);
        let root: LogicalRangeRef = await uniform(count, true);
        if (unknown) return root;
        let end = 0,
          batch: { from: number; to: number; hidden: boolean }[] = [];
        const flush = async () => {
          if (!batch.length) return;
          root = await maskLogicalRangeBatch(
            root,
            batch,
            "map-authored-appearance",
            async (ref: LogicalRangeRef) =>
              (await pages.read<null>(ref)) ?? readLogicalStatePage<null>(ref, signal),
            (page: LogicalRangePage<null>) => pages.write(page),
            signal,
          );
          batch = [];
        };
        for await (const { key } of changes.entries([], signal)) {
          const from = key[0] as number,
            to = key[1] as number;
          if (from > end) batch.push({ from: end, to: from, hidden: true });
          end = Math.max(end, to);
          if (batch.length >= 128) await flush();
        }
        if (end < count) batch.push({ from: end, to: count, hidden: true });
        await flush();
        return root;
      },
      { derived: true },
    );
    return new LogicalRange<null>(root, document.baseURI, undefined, null, readLogicalStatePage);
  } finally {
    await changes.release();
  }
}
