import { logicalNativeDocumentReader } from "../logical/program/logical-native-document-reader.mjs";
import { readStoredLogicalRange, storeLogicalRangeRoots } from "../logical/storage/logical-range-store.mjs";
import { logicalOutputsAvailable } from "../logical/storage/logical-output-entries.mjs";
import {
  inspectionScopeRuns,
  inspectionSourceScopes,
  joinInspectionScopes,
} from "./dsl-inspection-scopes.mjs";
import { logicalNodeAddress } from "../../src/shared/logical/logical-document.mjs";
import { logicalRangeRows } from "../../src/shared/logical/logical-range.mjs";
import { withTask } from "../../platform/task-progress.mjs";
import { fileURLToPath } from "node:url";
import { InputSnapshot } from "../storage/dependencies/inputs.mjs";
import { semanticSnapshotClosure, closureKey } from "../storage/dependencies/algorithm-keys.mjs";

// Resolve the same first native summary as nativeStructureChildren. Shards
// are transparent. The first child is normally the requested row itself.
async function firstSummary(owner, key, native, read, signal) {
  for await (const child of logicalRangeRows(owner.children, read, { signal })) {
    if (child.value.key === key) return { key, offset: child.start };
    const node = await native.node(child.value.node);
    if (node.tag === "summary") return { key: node.key, offset: child.start };
    if (node.type === "shard" && node.children.count) {
      const found = await firstSummary(node, key, native, read, signal);
      if (found) return { key: found.key, offset: child.start + found.offset };
    }
  }
}

/** One placed source owns a disjoint interval of the inspection document.
 * Only complete layout rows can be controls. A summary inside an atomic
 * card has no row of its own and never enters the directory. */
export async function inspectionSourceDisclosures({ store, manifest, signal, onPosition }) {
  const native = logicalNativeDocumentReader({ store, manifest, signal }),
    read = (ref) => readStoredLogicalRange(store, ref, signal),
    address = (key) => logicalNodeAddress("node", key),
    ends = new Map(),
    heads = [];
  let batch = [];
  const flush = async () => {
    await native.descriptors(batch);
    let pending = batch.filter(({ node }) => node.tag === "summary" && node.parent);
    for (const row of pending) row.parent = row.node.parent;
    while (pending.length) {
      const parents = await native.resolve(pending.map(({ parent }) => address(parent)));
      await native.descriptors(parents.values());
      const next = [];
      for (const row of pending) {
        const owner = parents.get(address(row.parent))?.node;
        if (!owner) throw Error("DSL 检查标题缺少原生父节点");
        if (owner.type === "shard" && owner.parent) {
          row.parent = owner.parent;
          next.push(row);
        } else if (owner.tag === "details") {
          const first = await firstSummary(owner, row.node.key, native, read, signal);
          if (first?.key !== row.node.key) continue;
          const end = row.start - first.offset + owner.span.count;
          if (!ends.has(end)) ends.set(end, []);
          ends.get(end).push(row.ordinal);
        }
      }
      pending = next;
    }
    // A control's end must be an exact layout boundary. Keep only pending
    // ends across batches, including a parent ending with its nested child.
    for (const row of batch) {
      const at = row.start + row.extent;
      const closing = ends.get(at);
      if (!closing) continue;
      for (const ordinal of closing) heads.push([ordinal, row.ordinal + 1]);
      ends.delete(at);
    }
    onPosition?.(batch.at(-1).ordinal + 1);
    batch = [];
  };
  try {
    for await (const { ordinal, start, extent, value } of logicalRangeRows(manifest.layout, read, {
      signal,
    })) {
      batch.push({ ordinal, start, extent, reference: value.node });
      if (batch.length === 1024) await flush();
    }
    if (batch.length) await flush();
    return heads.sort((a, b) => a[0] - b[0]);
  } finally {
    native.dispose();
  }
}

// Project an immutable selection once. A body is evidence for every enclosing
// label, but no label can keep another label alive without such a body.
async function selectionClosed(store, root, heads, signal, scopes, key) {
  if (!root.extent) return true;
  const visible = new Uint8Array(root.count);
  async function visit(ref, at) {
    signal?.throwIfAborted();
    if (!ref.extent) return;
    if (ref.count === ref.extent) {
      visible.fill(1, at, at + ref.count);
      return;
    }
    const page = await readStoredLogicalRange(store, ref, signal);
    if (page.children) {
      for (const child of page.children) {
        await visit(child, at);
        at += child.count;
      }
    } else for (const row of page.rows) visible[at++] = row.extent;
  }
  await visit(root, 0);
  if (key) scopes?.accept(key, visible);
  let cursor = visible.length,
    body = Infinity;
  for (let at = heads.length - 1; at >= 0; at--) {
    const [ordinal, end] = heads[at];
    while (--cursor > ordinal) if (visible[cursor]) body = cursor;
    const retained = body < end;
    if (retained !== Boolean(visible[ordinal])) return false;
  }
  return true;
}

// sourceSelectionRoots partitions owned rows by type and by lane. If each
// part is closed, every covered body row has the same type and lane as its
// label. Unions within a dimension and intersections across dimensions can
// therefore reuse the proof. User edits still need incremental repair.
export async function inspectionSelectionsClosed(store, source, heads, signal, scopes) {
  const members = source.sourceMembers;
  if (!members) return true;
  if (!members.coverageLayout) return false;
  let closed = await selectionClosed(store, members.coverageLayout, heads, signal);
  for (const [key, mask] of Object.entries(members.selections ?? {}))
    if (!(await selectionClosed(store, mask.root, heads, signal, scopes, key))) closed = false;
  return closed;
}

// Carry just the distance from the preceding label and the length including
// the label. No node identities, user decisions or physical paths travel here.
export function inspectionDisclosureDirectory(manifest, sources) {
  const { layout } = manifest,
    binding = { layout: layout.digest, members: manifest.sourceMembers?.root.digest };
  if (sources.every((s) => s.closed)) return { ...binding, closed: true };
  const spans = [];
  let offset = 0,
    previous = 0;
  for (const { count, heads } of sources) {
    for (const [ordinal, end] of heads) {
      spans.push(offset + ordinal - previous, end - ordinal);
      previous = offset + ordinal;
    }
    offset += count;
  }
  if (offset !== layout.count) throw Error("DSL 检查标题与正文排版范围不一致");
  return { ...binding, spans };
}

export function prepareInspectionDisclosures({ root, session, content, manifest, signal }) {
  return withTask("整理 DSL 折叠标题与分工", async (task) => {
    const store = session.store,
      snapshot = new InputSnapshot(),
      closure = await semanticSnapshotClosure(root, snapshot, [fileURLToPath(import.meta.url)]),
      implementation = closureKey(root, closure),
      read = (ref) => readStoredLogicalRange(store, ref, signal),
      meter = task.meter("layout", { total: manifest.layout.count, unit: "阅读行" }),
      scopeMeter = task.meter("scopes", { unit: "个原文分组" }),
      sources = [],
      combinations = Boolean(manifest.sourceMembers?.selections);
    let completed = 0;
    for await (const { value } of logicalRangeRows(content.placedSources, read, { signal })) {
      task.current(value.key, "核对标题与正文");
      const placed = JSON.parse(await store.get(value.body)),
        body = placed.content.document.manifest,
        result = await session.node(
          "dsl-inspection-disclosures",
          1,
          { body, combinations },
          [implementation],
          async () => {
            const source = JSON.parse(await store.get(body));
            const heads = await inspectionSourceDisclosures({
              store,
              manifest: source,
              signal,
              onPosition: (at) => meter.set(completed + at),
            });
            const scopes = combinations ? inspectionScopeRuns() : null;
            const closed = await inspectionSelectionsClosed(store, source, heads, signal, scopes);
            return {
              count: source.layout.count,
              heads,
              closed,
              ...(scopes
                ? await inspectionSourceScopes(store, source, scopes, signal, (type, lane) => {
                    task.current(value.key, type + " · 分工 " + (lane + 1));
                    scopeMeter.add(1);
                  })
                : {}),
            };
          },
          {
            signal,
            restore: (value) => !combinations || logicalOutputsAvailable(store, value.outputs, signal),
          },
        );
      sources.push(result.value);
      completed += result.value.count;
      meter.set(completed);
    }
    const disclosures = inspectionDisclosureDirectory(manifest, sources);
    if (!combinations) return { disclosures };
    const joined = await joinInspectionScopes(store, sources, signal);
    return {
      disclosures,
      pairs: joined.pairs,
      outputs: await storeLogicalRangeRoots(
        store,
        [...sources.map((s) => s.outputs), joined.outputs],
        signal,
      ),
    };
  });
}
