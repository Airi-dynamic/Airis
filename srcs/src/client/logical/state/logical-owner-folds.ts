import type { LogicalDocument, LogicalDocumentNode } from "../logical-document";
import { LogicalRange } from "../logical-range";
import { createLogicalRangeBuilder } from "../logical-range-build";
import { LogicalStateWorkspace, readLogicalStatePage, type LogicalStateStore } from "./logical-state-store";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield";

/** A query's disclosure proof is a pair of ordinary count/extent ranges.
 * Read saved controls once; do not rediscover their ancestry for every hit.
 * The temporary sorted frontier spills through the existing workspace budget. */
export async function logicalOwnerFoldRanges(
  source: LogicalDocument,
  state: LogicalStateStore,
  reference: string | null,
  signal: AbortSignal,
) {
  const total = source.manifest.flow?.count;
  if (total === undefined) return;
  const workspace = new LogicalStateWorkspace(undefined, { memoryBytes: 64 * 1024 }),
    budget = createReaderTaskBudget(signal);
  let changed = false,
    expands = false;
  const append = async (kind: string, from: number, to: number) => {
    if (from < to) await workspace.put([kind, from, to], null, signal);
  };
  try {
    for (const [gte, lt] of [
      ["0", ":"],
      ["a", "g"],
    ]) {
      let after: string | undefined;
      for (;;) {
        const page: { entries: [string, unknown][]; next: string | null } = await state.range(
          { gte, lt, after, limit: 128 },
          signal,
          reference,
        );
        for (const [key, value] of page.entries) {
          if (!/^[a-f0-9]{64}$/u.test(key)) continue;
          const fold = value as { hidden?: boolean; open?: boolean } | null;
          if (
            !fold ||
            typeof fold !== "object" ||
            (typeof fold.hidden !== "boolean" && typeof fold.open !== "boolean")
          )
            continue;
          const committed = source.committedDisclosure({ key }),
            node = committed?.node ?? (await source.node(key, signal)),
            attributes =
              committed?.attributes ?? (await source.attributes(node as LogicalDocumentNode, signal)),
            has = (name: string) => attributes.some((attribute) => attribute.name === name);
          // Component/source-view choices share this state head. Only the
          // same controls read by exact ancestry can change author folding.
          if (node.tag !== "details" && !has("data-section-body") && !has("data-search-folded")) continue;
          const authoredClosed = has("hidden") || (node.tag === "details" && !has("open")),
            // A source-only update does not set details.open. Match native
            // restoration, which retains its authored open attribute then.
            closed =
              !!fold.hidden ||
              fold.open === false ||
              (node.tag === "details" && fold.open === undefined && !has("open"));
          if (closed === authoredClosed) continue;
          const position =
            committed && node.span
              ? { from: committed.range.to - node.span.count, to: committed.range.to }
              : await source.position(node as LogicalDocumentNode, signal);
          changed = true;
          expands ||= !closed;
          await append("affected", position.from, position.to);
          if (closed) {
            if (node.tag === "details") {
              if (committed) {
                await append("closed", Math.max(committed.range.from, position.from + 1), position.to);
              } else
                for await (const child of source
                  .range<{ node: string | LogicalDocumentNode }>((node as LogicalDocumentNode).children)
                  .range(0, node.children.count, signal)) {
                  const content = await source.read(child.value.node, signal);
                  if (content.tag === "summary") continue;
                  const from = position.from + child.start;
                  await append("closed", Math.max(from, position.from + 1), from + child.extent);
                }
            } else if (
              attributes.some(({ name }) => name === "data-section-body" || name === "data-search-folded")
            ) {
              // The control itself and its first descendant can share a flow
              // coordinate. Leave that boundary to the exact ancestor rule.
              await append("closed", position.from + 1, position.to);
            }
          }
          const pending = budget();
          if (pending) await pending;
        }
        if (page.next === null) break;
        after = page.next;
      }
    }
    if (!changed) return;
    const range = async (kind: string) => {
      const writer = createLogicalRangeBuilder<boolean>(signal, { pageRows: 128, pageBytes: 16 * 1024 });
      let cursor = 0,
        end = 0;
      const append = async (value: boolean, extent: number) => {
        if (extent > 0) await writer.append({ value, extent });
      };
      for await (const { key } of workspace.entries([kind], signal)) {
        const from = key[1] as number,
          to = key[2] as number;
        if (from > end) {
          await append(true, end - cursor);
          await append(false, from - end);
          cursor = from;
        }
        end = Math.max(end, to);
      }
      await append(true, end - cursor);
      await append(false, total - end);
      return new LogicalRange<boolean>(
        await writer.snapshot(),
        document.baseURI,
        undefined,
        null,
        readLogicalStatePage,
      );
    };
    return { affected: await range("affected"), closed: await range("closed"), expands };
  } finally {
    await workspace.release();
  }
}
