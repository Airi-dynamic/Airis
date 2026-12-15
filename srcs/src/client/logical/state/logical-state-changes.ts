import { IndexTree } from "../../../shared/search/index-tree.mjs";
import { portableIndexCodec } from "../../../shared/search/index-codec.mjs";
import { LOGICAL_ADDRESS_LIMITS } from "../../../shared/logical/logical-addresses.mjs";
import type { LogicalAddressIndex } from "../logical-addresses";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield";

type Root = LogicalAddressIndex["root"];
type Row = { key: string; value: string; size: number; inline?: string };
type Node = { kind: "leaf"; rows: Row[] } | { kind: "branch"; children: Omit<Root, "layout">[] };
type Cursor = { kind: "tree"; root: Root } | { kind: "value"; row: Row };
export type LogicalStateChange = { key: string; before: unknown; after: unknown };

/** Merge two immutable radix frontiers, skipping identical subtrees. Only
 * active index paths, one leaf per side and actual changed values are read;
 * comparison never builds a table of either complete state snapshot. */
export async function* logicalStateChanges(
  before: Root | null,
  after: Root | null,
  read: (digest: string) => Promise<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<LogicalStateChange> {
  const tree = new IndexTree({ get: read }, LOGICAL_ADDRESS_LIMITS),
    previous: Cursor[] = before ? [{ kind: "tree", root: before }] : [],
    next: Cursor[] = after ? [{ kind: "tree", root: after }] : [],
    budget = createReaderTaskBudget(signal);
  const first = (cursor: Cursor) => (cursor.kind === "tree" ? cursor.root.first : cursor.row.key);
  const expand = async (stack: Cursor[]) => {
    const cursor = stack.pop()!;
    if (cursor.kind !== "tree") throw Error("阅读状态比较游标无效");
    const node = (await tree.inspect(cursor.root)) as Node;
    signal.throwIfAborted();
    const children: Cursor[] =
      node.kind === "branch"
        ? node.children.map((root) => ({ kind: "tree", root: { ...root, layout: tree.layout } }))
        : node.rows.map((row) => ({ kind: "value", row }));
    for (let index = children.length - 1; index >= 0; index--) stack.push(children[index]);
  };
  const value = async (row: Row | undefined) => {
    if (!row) return undefined;
    if (row.inline !== undefined) return JSON.parse(row.inline) as unknown;
    const bytes = await read(row.value);
    if (bytes.length !== row.size) throw Error("阅读状态值大小不一致");
    signal.throwIfAborted();
    return JSON.parse(portableIndexCodec.decode(bytes)) as unknown;
  };
  while (previous.length || next.length) {
    const pause = budget();
    if (pause) await pause;
    const a = previous.at(-1),
      b = next.at(-1);
    if (a?.kind === "tree" && b?.kind === "tree" && a.root.ref === b.root.ref) {
      previous.pop();
      next.pop();
      continue;
    }
    if (a?.kind === "tree" || b?.kind === "tree") {
      // Expand the containing/larger frontier first. Compression and local
      // splits can change its shape while retaining entire opposite subtrees.
      if (a?.kind === "tree" && (b?.kind !== "tree" || a.root.count >= b.root.count)) await expand(previous);
      else await expand(next);
      continue;
    }
    const key = a && (!b || first(a) < first(b)) ? first(a) : first(b!),
      old = a?.row.key === key ? (previous.pop() as Extract<Cursor, { kind: "value" }>) : undefined,
      current = b?.row.key === key ? (next.pop() as Extract<Cursor, { kind: "value" }>) : undefined;
    if (old && current && old.row.value === current.row.value) continue;
    const values = await Promise.all([value(old?.row), value(current?.row)]);
    signal.throwIfAborted();
    yield { key, before: values[0], after: values[1] };
  }
}
