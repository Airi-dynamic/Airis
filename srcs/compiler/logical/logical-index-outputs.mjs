import { logicalAddressFile } from "../../src/shared/logical/logical-addresses.mjs";
import { logicalRangeRefValid } from "../../src/shared/logical/logical-range.mjs";
import { LogicalRangeWriter } from "./storage/logical-range-writer.mjs";
import { publishContentBatch } from "../content/content-publication-buffer.mjs";
import { readStoredLogicalRange, storeLogicalRangeEntries } from "./storage/logical-range-store.mjs";

/** Pair each current radix subtree with its exact public resource closure.
 * The ordinary output ranges stay compiler-private; index wire bytes and
 * semantic addresses remain independent of this ownership correspondence. */
export function logicalIndexOutputBuilder({ store, signal }) {
  return {
    leaf(reference, rows) {
      const hashes = new Set([reference.ref]);
      for (const row of rows) if (row.inline === undefined) hashes.add(row.value);
      return storeLogicalRangeEntries(
        store,
        [...hashes].map((hash) => [logicalAddressFile(hash), hash]),
        signal,
        { inlineBytes: 4096 },
      );
    },
    async branch(reference, children) {
      const own = await storeLogicalRangeEntries(
          store,
          [[logicalAddressFile(reference.ref), reference.ref]],
          signal,
          { inlineBytes: 4096 },
        ),
        pending = new Map(),
        writer = new LogicalRangeWriter(
          (bytes, hash) => {
            pending.set(hash, bytes);
            return logicalAddressFile(hash);
          },
          // One bounded radix branch keeps its children in exact index order,
          // including children whose complete output range is inline.
          { fanout: Number.MAX_SAFE_INTEGER, pageBytes: Number.MAX_SAFE_INTEGER },
        );
      writer.appendRange(own);
      for (const child of children) writer.appendRange(child);
      const outputs = writer.finish();
      await publishContentBatch(store, pending, signal);
      return outputs;
    },
  };
}

/** Follow only changed index paths. Equal subtree references retain their
 * complete prior output ranges; removed children never enter the new root. */
export async function storeLogicalIndexOutputs({
  store,
  tree,
  root,
  previous,
  previousOutputs,
  signal,
  builder = logicalIndexOutputBuilder({ store, signal }),
}) {
  if (!root) return null;
  const prior =
    previousOutputs?.version === 1 &&
    previousOutputs.root === previous?.ref &&
    previous.layout === root.layout &&
    logicalRangeRefValid(previousOutputs.outputs)
      ? previousOutputs.outputs
      : null;
  const match = async (target, reference, outputs) => {
    if (target.first < reference.first || target.last > reference.last) return null;
    if (target.ref === reference.ref) return outputs;
    const node = await tree.inspect({ ...reference, layout: previous.layout });
    if (node.kind !== "branch") return null;
    const page = await readStoredLogicalRange(store, outputs, signal);
    if (page.children?.length !== node.children.length + 1)
      throw Error("Completed logical index outputs differ from their index");
    for (const [at, child] of node.children.entries())
      if (target.first >= child.first && target.last <= child.last)
        return match(target, child, page.children[at + 1]);
    return null;
  };
  const complete = async (reference) => {
    signal?.throwIfAborted();
    const retained = prior && (await match(reference, previous, prior));
    if (retained) return retained;
    const node = await tree.inspect({ ...reference, layout: root.layout });
    if (node.kind === "leaf") return builder.leaf(reference, node.rows);
    const children = [];
    for (const child of node.children) children.push(await complete(child));
    return builder.branch(reference, children);
  };
  return { version: 1, root: root.ref, outputs: await complete(root) };
}
