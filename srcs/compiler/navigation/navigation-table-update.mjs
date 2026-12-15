/** Persistent hash-tree edits. No unchanged table inventory is supplied or
 * materialized by the caller. This proves table transformation, not semantic
 * dependency independence: collectors must still justify their record delta. */
import { canonical, digest, keyOf } from "../storage/content-identity.mjs";
import { validateRef, tableRefs, NAV_LIMIT } from "./navigation-protocol.mjs";
import { withNavigationPartitions } from "./navigation-partition-memo.mjs";

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const ordered = (values) => [...values].sort(([a], [b]) => compare(a, b));
// Sum of entry bytes plus one comma per entry is additive across hash buckets.
// For a nonempty table, flattened array bytes = weight + 1. No subtree scan is
// necessary to prove that a canonical oversized branch has not become smaller.
const weight = (entries) => entries.reduce((sum, entry) => sum + Buffer.byteLength(canonical(entry)) + 1, 0);
const layoutInput = (ref, { resources, leafBytes }) => ({
  normalized: keyOf("NavigationTableLayout/1", ref, resources, leafBytes),
});
export function certifyTableLayout(partitions, ref, options, verify) {
  return partitions.partition("table-layout", layoutInput(ref, options), verify);
}

export async function updateNavigationTable(
  graph,
  base,
  changes,
  { resources = false, leafBytes = 32768 } = {},
) {
  base = structuredClone(validateRef(base));
  if (!Number.isSafeInteger(leafBytes) || leafBytes < 2 || leafBytes > NAV_LIMIT)
    throw Error("invalid table leaf budget");
  if (!Array.isArray(changes)) throw Error("table changes must be an array");
  const edits = structuredClone(changes).sort((a, b) => compare(a?.key, b?.key));
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i];
    if (
      !edit ||
      typeof edit.key !== "string" ||
      !edit.key ||
      (i && edits[i - 1].key === edit.key) ||
      !["set", "delete"].includes(edit.op) ||
      Object.keys(edit).some((k) => !["key", "op", "value"].includes(k)) ||
      (edit.op === "set"
        ? !Object.hasOwn(edit, "value") || edit.value === undefined
        : Object.hasOwn(edit, "value"))
    )
      throw Error("invalid/duplicate navigation table change");
  }
  const serialized = canonical(edits);
  graph.counters.tableDeltaInputBytes =
    (graph.counters.tableDeltaInputBytes ?? 0) + Buffer.byteLength(serialized);
  graph.counters.tableDeltaRecords = (graph.counters.tableDeltaRecords ?? 0) + edits.length;
  return withNavigationPartitions(
    graph,
    async (partitions) => {
      const decoded = new Map();
      const load = async (ref) => {
        if (!decoded.has(ref.hash)) decoded.set(ref.hash, graph.read(ref));
        return decoded.get(ref.hash);
      };
      // Old tables acquire one complete layout proof. Normal table assembly emits
      // this proof already, so known immutable roots need zero bootstrap reads.
      const check = async (ref, prefix = "") => {
        const node = await load(ref);
        if (node.kind !== "table") throw Error("expected navigation table");
        if (node.entries) {
          if (node.resources !== resources || !Array.isArray(node.entries))
            throw Error("table resource policy mismatch");
          let prior = null,
            size = 2;
          for (const entry of node.entries) {
            if (
              !Array.isArray(entry) ||
              entry.length !== 2 ||
              typeof entry[0] !== "string" ||
              !entry[0] ||
              (prior !== null && compare(prior, entry[0]) >= 0) ||
              !digest(entry[0]).startsWith(prefix)
            )
              throw Error("invalid table key routing/order");
            prior = entry[0];
            size += Buffer.byteLength(canonical(entry)) + (size === 2 ? 0 : 1);
          }
          if (size > leafBytes || (prefix && !node.entries.length)) throw Error("noncanonical table leaf");
          const exact = {
            version: 1,
            kind: "table",
            entries: node.entries,
            resources,
            refs: [
              ...new Map(tableRefs(node.entries, resources).map((ref) => [ref.hash, ref])).values(),
            ].sort((a, b) => compare(a.hash, b.hash)),
          };
          if (canonical(exact) !== canonical(node)) throw Error("unexpected table leaf fields");
          return { size, count: node.entries.length };
        }
        if (!node.children || prefix.length >= 64 || !Object.keys(node.children).length)
          throw Error("invalid table branch");
        const expectedRefs = [
          ...new Map(Object.values(node.children).map((ref) => [ref.hash, ref])).values(),
        ].sort((a, b) => compare(a.hash, b.hash));
        if (
          canonical(node) !==
          canonical({ version: 1, kind: "table", children: node.children, refs: expectedRefs })
        )
          throw Error("unexpected table branch fields");
        let size = 2,
          count = 0;
        for (const [edge, child] of ordered(Object.entries(node.children))) {
          if (!/^[a-f0-9]$/u.test(edge)) throw Error("invalid table hash edge");
          const value = await check(validateRef(child), prefix + edge);
          size += value.size - 2 + (count ? 1 : 0);
          count += value.count;
        }
        if (size <= leafBytes) throw Error("noncanonical table branch should be a leaf");
        return { size, count };
      };
      await certifyTableLayout(partitions, base, { resources, leafBytes }, async () => {
        await check(base);
        return base;
      });
      const input = {
        normalized: keyOf("NavigationTableDelta/1", base, resources, leafBytes, digest(serialized)),
      };
      const result = await partitions.partition("table-delta", input, async () => {
        if (!edits.length) return base;
        const collapse = async (children) => {
          const entries = [],
            pending = [...Object.values(children)];
          let size = 2;
          // Stop as soon as the leaf budget is exceeded. This bounded look-ahead
          // permits canonical collapse without scanning every unchanged descendant.
          while (pending.length) {
            const node = await load(pending.pop());
            if (node.entries)
              for (const entry of node.entries) {
                size += Buffer.byteLength(canonical(entry)) + (entries.length ? 1 : 0);
                entries.push(entry);
                if (size > leafBytes) return null;
              }
            else pending.push(...Object.values(node.children));
          }
          return entries;
        };
        const pack = (entries, depth) => graph.table(entries, { resources, leafBytes, depth, partitions });
        const update = async (ref, items, depth) => {
          const node = await load(ref);
          if (node.entries) {
            const values = new Map(node.entries);
            let changed = false;
            for (const edit of items) {
              if (edit.op === "delete") changed = values.delete(edit.key) || changed;
              else if (!values.has(edit.key) || canonical(values.get(edit.key)) !== canonical(edit.value)) {
                values.set(edit.key, edit.value);
                changed = true;
              }
            }
            if (!changed) return { ref, empty: values.size === 0, weightDelta: 0 };
            const entries = [...values],
              weightDelta = weight(entries) - weight(node.entries);
            return { ref: await pack(entries, depth), empty: values.size === 0, weightDelta };
          }
          const children = { ...node.children },
            groups = new Map();
          let changed = false,
            weightDelta = 0;
          for (const edit of items) {
            const edge = digest(edit.key)[depth];
            if (!groups.has(edge)) groups.set(edge, []);
            groups.get(edge).push(edit);
          }
          for (const [edge, group] of groups) {
            const prior = children[edge];
            if (!prior) {
              const added = group.filter((edit) => edit.op === "set").map((edit) => [edit.key, edit.value]);
              if (added.length) {
                children[edge] = await pack(added, depth + 1);
                changed = true;
                weightDelta += weight(added);
              }
            } else {
              const next = await update(prior, group, depth + 1);
              weightDelta += next.weightDelta;
              if (next.empty) {
                delete children[edge];
                changed = true;
              } else if (next.ref.hash !== prior.hash) {
                children[edge] = next.ref;
                changed = true;
              }
            }
          }
          if (!changed) return { ref, empty: false, weightDelta: 0 };
          // check(base) or its producer certificate proves every existing branch is
          // oversized. Nonnegative exact byte change therefore cannot collapse it.
          // Shrinking edits retain the bounded canonical-collapse check.
          const small = weightDelta < 0 ? await collapse(children) : null;
          if (small) return { ref: await pack(small, depth), empty: small.length === 0, weightDelta };
          return {
            ref: await graph.put("table", { children }, Object.values(children)),
            empty: false,
            weightDelta,
          };
        };
        return (await update(base, edits, 0)).ref;
      });
      // Derivation from a checked base plus the exact edit recipe establishes the
      // new layout. Recording this proof avoids a whole-tree bootstrap next time.
      await certifyTableLayout(partitions, result, { resources, leafBytes }, async () => result);
      return result;
    },
    { namespace: "base-navigation", entry: "srcs/compiler/symbols/symbols-graph.mjs" },
  );
}
