/** Incremental normalization tree. Recipes contain current, validated fact
 * identities; they do not infer that old language-service answers are valid.
 * Canonical output is the existing navigation table, not a new delivery ABI. */
import { digest, keyOf } from "../storage/content-identity.mjs";
import { mapPool, ioConcurrency } from "../execution/execution-access.mjs";

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const resources = "symbol-records",
  leafBytes = 32768;
function admission(limit) {
  let active = 0;
  const waiting = [];
  return async (run) => {
    if (active >= limit) await new Promise((resolve) => waiting.push(resolve));
    else active++;
    try {
      return await run();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

// Merge canonical children. Stop after the first leaf-budget overflow, rather
// than flattening the whole output to find out whether the parent can collapse.
export async function joinSymbolTableChildren(graph, children) {
  const entries = [],
    pending = Object.values(children);
  let size = 2;
  while (pending.length) {
    // Descend to a leaf immediately. Breadth-first traversal would inspect an
    // entire wide frontier before discovering the first oversized payload.
    const node = await graph.read(pending.pop());
    if (node.kind !== "table") throw Error("symbol normalization child is not a table");
    if (node.entries) {
      if (node.resources !== resources) throw Error("symbol normalization resource policy differs");
      for (const entry of node.entries) {
        size += Buffer.byteLength(JSON.stringify(entry)) + (entries.length ? 1 : 0);
        entries.push(entry);
        if (size > leafBytes) return graph.put("table", { children }, Object.values(children));
      }
    } else pending.push(...Object.values(node.children));
  }
  entries.sort(([a], [b]) => compare(a, b));
  return graph.table(entries, { resources });
}

export async function normalizeSymbolTree(
  graph,
  records,
  { partitions, normalize, onProgress = () => {} } = {},
) {
  if (typeof normalize !== "function") throw Error("symbol normalization callback required");
  const ordered = [...records].sort((a, b) => compare(a.id, b.id));
  let completed = 0;
  for (let i = 0; i < ordered.length; i++) {
    const row = ordered[i];
    if (
      typeof row.id !== "string" ||
      !row.id ||
      (i && ordered[i - 1].id === row.id) ||
      !/^[a-f0-9]{64}$/u.test(row.identity) ||
      !Number.isSafeInteger(row.bytes) ||
      row.bytes < 0
    )
      throw Error("invalid/duplicate normalized symbol input");
  }
  graph.counters.symbolNormalizationInputs = (graph.counters.symbolNormalizationInputs ?? 0) + ordered.length;
  const transform = async (row) => {
    const value = await normalize(row.id);
    graph.counters.symbolNormalizedRecords = (graph.counters.symbolNormalizedRecords ?? 0) + 1;
    return [row.id, value];
  };
  // Independent full assembly is intentionally not the incremental join path.
  if (!partitions) return graph.table(await mapPool(ordered, ioConcurrency(), transform), { resources });
  const routes = new Map(ordered.map((row) => [row.id, digest(row.id)])),
    admit = admission(ioConcurrency());
  const plan = (items, depth) => {
    // Raw answers can contain thousands of locations while their normalized
    // symbol stores a single page reference. Raw byte size is therefore not a
    // useful partition boundary. Bound transformation work by record count;
    // the output codec still enforces its exact canonical byte budget.
    // Leave room for bucket skew before a radix level multiplies proof writes by sixteen.
    const leaf = items.length <= 128;
    if (leaf)
      return {
        items,
        count: items.length,
        depth,
        identity: keyOf(
          "SymbolNormalizationLeaf/1",
          depth,
          items.map((x) => [x.id, x.identity]),
        ),
      };
    if (depth >= 64) throw Error("symbol normalization routing collision");
    const buckets = new Map();
    for (const row of items) {
      const edge = routes.get(row.id)[depth];
      if (!buckets.has(edge)) buckets.set(edge, []);
      buckets.get(edge).push(row);
    }
    const children = [...buckets]
      .sort(([a], [b]) => compare(a, b))
      .map(([edge, rows]) => [edge, plan(rows, depth + 1)]);
    return {
      children,
      count: items.length,
      depth,
      identity: keyOf(
        "SymbolNormalizationBranch/1",
        depth,
        children.map(([edge, child]) => [edge, child.identity]),
      ),
    };
  };
  const run = async (node) => {
    let computed = false;
    const compute = async () => {
      computed = true;
      if (node.items)
        return admit(async () => {
          const entries = await mapPool(node.items, ioConcurrency(), transform);
          // This whole bounded leaf already has a normalization proof. Memoizing
          // its internal table encoder again duplicates proofs and transactions.
          return graph.table(entries, { resources, depth: node.depth });
        });
      const children = Object.fromEntries(
        await mapPool(node.children, ioConcurrency(), async ([edge, child]) => [edge, await run(child)]),
      );
      return admit(() => joinSymbolTableChildren(graph, children));
    };
    const result = await (partitions
      ? partitions.partition("symbol-normalization", { normalized: node.identity }, compute)
      : compute());
    // A reused branch covers all of its input records without visiting leaves.
    // Count that same closed work once; computed branches report their leaves.
    if (node.items || !computed) onProgress({ completed: (completed += node.count), total: ordered.length });
    return result;
  };
  return run(plan(ordered, 0));
}
