/** Immutable table operations shared by file and symbol partitions. */
import { digest } from "../../storage/content-identity.mjs";
import { NavigationCodecGraph } from "./navigation-codec.mjs";
import { canonicalRecord } from "./navigation-ordered-data.mjs";
import { certifyTableLayout, updateNavigationTable } from "../navigation-table-update.mjs";

export class NavigationTableGraph extends NavigationCodecGraph {
  async table(entries, { resources = false, leafBytes = 32768, partitions, depth = 0 } = {}) {
    if (!partitions) return super.table(entries, { resources, leafBytes, depth });
    if (!Number.isSafeInteger(depth) || depth < 0 || depth > 64)
      throw Error("invalid navigation table depth");
    const captured = structuredClone(entries);
    const identities = new Map(
      captured.map(([key, value]) => {
        const bytes = canonicalRecord(value);
        this.counters.tablePartitionInputBytes =
          (this.counters.tablePartitionInputBytes ?? 0) + Buffer.byteLength(bytes);
        return [key, digest(bytes)];
      }),
    );
    const ref = await super.table(captured, {
      resources,
      leafBytes,
      depth,
      memo: (items, level, compute) => {
        const normalized = digest(
          canonicalRecord({
            resources,
            leafBytes,
            depth: level,
            entries: items.map(([key]) => [key, identities.get(key)]),
          }),
        );
        return partitions.partition("table-subtree", { normalized }, compute);
      },
    });
    if (depth === 0) await certifyTableLayout(partitions, ref, { resources, leafBytes }, async () => ref);
    return ref;
  }
  /** Explicit record deltas over an authenticated immutable table. */
  async updateTable(root, changes, options = {}) {
    return updateNavigationTable(this, root, changes, options);
  }
}
