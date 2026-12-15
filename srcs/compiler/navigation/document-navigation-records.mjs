/** Public excerpt containers, independent of private logical unit identities. */
import { gunzip } from "node:zlib";
import { promisify } from "node:util";
import { digest, keyOf, canonical } from "../storage/content-identity.mjs";
import { mapPool, ioConcurrency } from "../execution/execution-access.mjs";
import { NAV_LIMIT, navigationResourceRefs, validateRef } from "./navigation-protocol.mjs";
import { unwrapPayload } from "../../scripts/page/payload-script.mjs";
import {
  advanceNavigationRecords,
  navigationRecordImplementation,
} from "./records/navigation-record-plan.mjs";
import { navigationRecordRoots } from "./records/navigation-record-markup.mjs";
import { NAVIGATION_RECORD_PROTOCOL } from "../../src/shared/navigation/navigation-record-codec.mjs";
const decompress = promisify(gunzip),
  targetBytes = 64 * 1024;
export const documentNavigationRecordImplementation = () =>
  keyOf("document-navigation-records/1", NAVIGATION_RECORD_PROTOCOL, targetBytes);

export async function prepareDocumentNavigationRecords({
  store,
  source,
  logicalOutputs = {},
  externalRoots = [],
  previous,
  concurrency = ioConcurrency(),
  signal,
} = {}) {
  const implementation = documentNavigationRecordImplementation(),
    entries = Object.entries(logicalOutputs).sort(([a], [b]) => a.localeCompare(b));
  const roots = navigationRecordRoots(externalRoots),
    key = keyOf(implementation, entries, roots);
  let before, available;
  if (previous?.version === 2) {
    const hashes = Object.values(previous.outputs);
    available = new Map(await mapPool(hashes, concurrency, async (hash) => [hash, await store.has(hash)]));
    if (
      previous.key === key &&
      [...available.values()].every(Boolean) &&
      (await store.has(previous.inventory))
    )
      return { state: previous, work: { documentNavigationPacksReused: 1 } };
    const bytes = await store.get(previous.inventory);
    if (bytes) {
      before = JSON.parse(bytes);
      if (before.version !== 1 || before.implementation !== implementation) before = null;
    }
  }
  const oldMembers = new Map(before?.members.map((row) => [row.ref.hash, row]) ?? []),
    payloads = new Map(),
    members = new Map();
  let sourceBytes = 0,
    sourceObjects = 0;
  const payload = async (hash) => {
    if (payloads.has(hash)) return payloads.get(hash);
    // The pack consumes the owned bytes now. It needs no filesystem stamp
    // for a later availability check on each individual excerpt.
    let bytes = store.getAuthenticated ? await store.getAuthenticated(hash) : await store.get(hash);
    if (!bytes) {
      bytes = await source.get(hash);
      if (!bytes || (await store.put(bytes)) !== hash)
        throw Error("missing document navigation source: " + hash);
    }
    if (digest(bytes) !== hash) throw Error("corrupt document navigation source: " + hash);
    payloads.set(hash, bytes);
    sourceBytes += bytes.length;
    sourceObjects++;
    return bytes;
  };
  await mapPool(entries, concurrency, async ([name, hash]) => {
    signal?.throwIfAborted();
    if (name !== `symbol-assets/${hash}.js`) throw Error("invalid document navigation source: " + name);
    const old = oldMembers.get(hash);
    if (old) {
      validateRef(old.ref);
      old.edges.forEach(validateRef);
      members.set(hash, { ref: old.ref, edges: old.edges });
      return;
    }
    const plain = await decompress(unwrapPayload(await payload(hash)), { maxOutputLength: NAV_LIMIT }),
      value = JSON.parse(plain);
    if (value.version !== 1 || !Array.isArray(value.refs) || !["excerpt", "table"].includes(value.kind))
      throw Error("invalid document excerpt resource");
    members.set(hash, {
      ref: validateRef({ hash, data: digest(plain), bytes: plain.length }),
      edges: navigationResourceRefs(value),
    });
  });
  signal?.throwIfAborted();
  const descendants = new Set([...members.values()].flatMap((value) => value.edges.map((ref) => ref.hash)));
  const requested = [...members.values()]
    .filter((value) => !descendants.has(value.ref.hash))
    .map((value) => value.ref)
    .sort((a, b) => a.hash.localeCompare(b.hash));
  const external = new Map(
    roots.map((root) => [root.index.hash, { ref: root.index, location: root.location }]),
  );
  let retained;
  if (before) {
    const invalid = new Set(),
      parents = new Map(),
      oldExternal = new Map(previous.externalRoots.map((root) => [root.index.hash, root]));
    for (const [hash, row] of oldMembers) {
      const pack = row.location.pack;
      if (!members.has(hash) || !available.get(pack)) invalid.add(pack);
      else
        for (const edge of row.edges) {
          const child = oldMembers.get(edge.hash);
          if (child) {
            const dependent = parents.get(child.location.pack) ?? new Set();
            dependent.add(pack);
            parents.set(child.location.pack, dependent);
          } else if (
            canonical(oldExternal.get(edge.hash)?.location) !== canonical(external.get(edge.hash)?.location)
          )
            invalid.add(pack);
        }
    }
    // A surviving member cannot keep a container which also holds a deleted or
    // rewritten peer. Changed child pack identities also invalidate every parent
    // container that embeds them. Unrelated complete packs keep stable locators.
    const todo = [...invalid];
    for (let at = 0; at < todo.length; at++)
      for (const pack of parents.get(todo[at]) ?? [])
        if (!invalid.has(pack)) {
          invalid.add(pack);
          todo.push(pack);
        }
    const rows = new Map(
      [...oldMembers].filter(([hash, row]) => members.has(hash) && !invalid.has(row.location.pack)),
    );
    const counts = {};
    for (const row of rows.values()) counts[row.location.pack] = (counts[row.location.pack] ?? 0) + 1;
    const locations = new Map(
      [...oldMembers].map(([hash, row]) => [hash, { ref: row.ref, location: row.location }]),
    );
    for (const [hash, row] of oldExternal) locations.set(hash, { ref: row.index, location: row.location });
    // The accepted inventory owns exact member locations. The generic record
    // encoder needs no retained catalog here; its disposable catalog is ignored.
    retained = {
      previous: {
        version: 1,
        implementation: navigationRecordImplementation(),
        catalog: null,
        packCounts: counts,
        outputs: {},
      },
      reconcile: { previousRows: rows, previousLocations: locations },
    };
  }
  const packed = members.size
    ? await advanceNavigationRecords({
        store,
        source: { getAuthenticated: payload },
        members: [...members.values()],
        ...retained,
        external: async (hashes) =>
          new Map([...hashes].filter((hash) => external.has(hash)).map((hash) => [hash, external.get(hash)])),
        concurrency,
        signal,
        targetBytes,
      })
    : null;
  const inventory = await store.put(
    JSON.stringify({
      version: 1,
      implementation,
      members: [...members.values()]
        .sort((a, b) => a.ref.hash.localeCompare(b.ref.hash))
        .map((row) => ({ ...row, location: packed.locations.get(row.ref.hash) })),
    }),
  );
  const state = {
    version: 2,
    key,
    inventory,
    externalRoots: roots,
    roots: requested.map((index) => ({ index, location: packed.locations.get(index.hash) })),
    outputs: Object.freeze(packed?.checkpoint.outputs ?? {}),
  };
  return {
    state,
    work: {
      documentNavigationPacksBuilt: 1,
      documentNavigationLogicalObjects: members.size,
      documentNavigationSourceObjects: sourceObjects,
      documentNavigationSourceBytes: sourceBytes,
      documentNavigationRecordsEncoded: packed?.work.sourceObjects ?? 0,
      documentNavigationPhysicalObjects: Object.keys(state.outputs).length,
    },
  };
}
