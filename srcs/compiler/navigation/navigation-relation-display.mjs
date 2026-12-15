import { canonical, digest } from "../storage/content-identity.mjs";
import { setImmediate } from "node:timers/promises";
import { compilerResources } from "../execution/execution-access.mjs";

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const locationKey = (loc) => digest(JSON.stringify([loc.file, loc.start, loc.end]));
const batchRows = 256;
const bulkBytes = new WeakMap();

/** Bounded edits into the ordinary authenticated table. Last occurrence wins
 * just as the prior Map did; canonical table shape is independent of batches. */
function tableWriter(graph, partitions) {
  const rows = new Map();
  let root,
    bytes = 0;
  const flush = async () => {
    const entries = [...rows].map(([key, row]) => [key, row.value]);
    root = root
      ? await graph.updateTable(
          root,
          entries.map(([key, value]) => ({ op: "set", key, value })),
        )
      : await graph.table(entries, { partitions });
    rows.clear();
    bytes = 0;
  };
  return {
    async append(key, value) {
      const prior = rows.get(key);
      if (prior) {
        bytes -= prior.bytes;
        rows.delete(key);
      }
      const size = Buffer.byteLength(canonical([key, value]));
      if (rows.size && (rows.size >= batchRows || bytes + size > 64 * 1024)) await flush();
      rows.set(key, { value, bytes: size });
      bytes += size;
    },
    async finish() {
      if (rows.size) await flush();
      return root;
    },
  };
}

async function* tableLeaves(graph, root) {
  const pending = [root];
  while (pending.length) {
    const value = await graph.read(pending.pop());
    if (value.entries) yield value.entries;
    else pending.push(...Object.values(value.children));
  }
}

/** Preserve the existing inline/page ABI without a complete unique Map,
 * sorted copy, or projected location array for a large relation. Source fact
 * capture and its identity still belong to the enclosing normalization. */
export function packNavigationRelation(graph, plan, projectLocation, partitions) {
  // A single location needs neither a deduplication map nor a routing hash
  // unless it overflows the inline record. Key order does not affect JSON size.
  if (plan.locations.length === 1) {
    const loc = plan.locations[0];
    const values = [projectLocation(loc)];
    return Buffer.byteLength(JSON.stringify(values)) <= 2048
      ? values
      : graph.table([[locationKey(loc), values[0]]]);
  }
  const small = new Map();
  let at = 0;
  while (at < plan.locations.length && small.size <= 8) {
    const loc = plan.locations[at++];
    small.set(locationKey(loc), loc);
  }
  const inline = small.size <= 8;
  const compute = async () => {
    // A projection adds up to 240 UTF-16 units of preview plus coordinates
    // and table entries per address. Share the bulk allowance across active
    // relations on this graph; overflow retains the bounded spool below.
    const count = plan.locations.length;
    const charge = count > batchRows ? count * 2048 + (plan.bytes ?? 0) : 0;
    if (!charge || charge <= compilerResources().memoryBytes / 32 - (bulkBytes.get(graph) ?? 0)) {
      if (charge) bulkBytes.set(graph, (bulkBytes.get(graph) ?? 0) + charge);
      try {
        for (let i = at; i < count; i++) {
          const loc = plan.locations[i];
          small.set(locationKey(loc), loc);
        }
        const ordered = [...small].sort(([a], [b]) => compare(a, b));
        // Source projection is synchronous. Only paginated tables perform
        // I/O. Yield between large spans without queuing one task per point.
        const values = [];
        for (const [, loc] of ordered) {
          if (values.length && values.length % 2048 === 0) await setImmediate();
          values.push(projectLocation(loc));
        }
        return inline && Buffer.byteLength(JSON.stringify(values)) <= 2048
          ? values
          : await graph.table(ordered.map(([key], index) => [key, values[index]]));
      } finally {
        if (charge) bulkBytes.set(graph, bulkBytes.get(graph) - charge);
      }
    }
    // Spool raw identities first, so duplicate positions are projected only
    // once even if distant input records repeat or replace an earlier entry.
    const input = tableWriter(graph, partitions);
    for (const [key, loc] of small) await input.append(key, loc);
    for (let index = at; index < plan.locations.length; index++) {
      const loc = plan.locations[index];
      await input.append(locationKey(loc), loc);
    }
    const raw = await input.finish(),
      output = tableWriter(graph, partitions);
    for await (const entries of tableLeaves(graph, raw)) {
      for (const [key, loc] of entries) await output.append(key, projectLocation(loc));
    }
    return output.finish();
  };
  // The enclosing caller already validated every input location and source
  // hash. A completed exact relation proof can skip both the spool and display.
  return !inline && partitions
    ? partitions.partition("relation-pages", { normalized: plan.identity }, compute)
    : compute();
}
