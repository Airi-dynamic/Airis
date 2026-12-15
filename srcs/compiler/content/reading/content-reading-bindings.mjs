import { gunzipSync } from "node:zlib";
import { IndexTree } from "../../index/index-tree.mjs";
import { digest, keyOf } from "../../storage/content-identity.mjs";
import { readStoredLogicalRange } from "../../logical/storage/logical-range-store.mjs";
import { logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";
import {
  logicalAddressFile,
  logicalAddressLimitsFor,
  logicalAddressIndexValid,
} from "../../../src/shared/logical/logical-addresses.mjs";
import { logicalNodeAddress } from "../../../src/shared/logical/logical-document.mjs";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { indexTreeChangedKeys } from "../../index/index-tree-diff.mjs";
import { readContentReadingGroupProduct } from "./content-reading-group-product.mjs";
import { readContentReadingSemanticProduct } from "./content-reading-semantic-product.mjs";
import { bindReadingPositions } from "./content-reading-position-bindings.mjs";

const batchSize = 256;
const sameProduct = (a, b) => a?.key === b?.key && a?.result === b?.result && typeof a?.key === "string";

/** The completed reading product already records its real source manifest.
 * Compare immutable address subtrees before resolving native identities again;
 * an unavailable/older manifest retains the ordinary current-index lookup. */
async function readingPreviousManifest({ store, previousReading, previous, page }) {
  if (!previousReading || !previous) return null;
  try {
    const { product } = await readContentReadingGroupProduct(store, previousReading);
    if (product.page !== page || !product.inputs.manifest) return null;
    const bytes = await store.get(product.inputs.manifest);
    if (!bytes) return null;
    const manifest = JSON.parse(bytes);
    return previous.layoutRoot === manifest.layout?.digest &&
      previous.flowRoot === manifest.flow?.digest &&
      previous.contentRoot === manifest.content?.digest
      ? manifest
      : null;
  } catch (error) {
    if (error.code !== "PAGE_PAYLOADS_UNAVAILABLE") throw error;
    return null;
  }
}

async function readingIndexChanges({ store, manifest, priorManifest, previousSemantic, page, signal }) {
  if (!priorManifest || !previousSemantic) return null;
  try {
    const priorSemantic = await readContentReadingSemanticProduct(store, previousSemantic, { page });
    if (priorSemantic.inputs.manifest !== keyOf(priorManifest)) return null;
    const before = priorManifest.index,
      after = manifest.index;
    if (
      !logicalAddressIndexValid(before) ||
      !logicalAddressIndexValid(after) ||
      before.kind !== after.kind ||
      before.root.layout !== after.root.layout
    )
      return null;
    const tree = new IndexTree(
      {
        get: async (hash) => {
          signal?.throwIfAborted();
          const bytes = await store.get(hash);
          if (!bytes)
            throw Object.assign(Error("Previous reading index is unavailable"), {
              code: "PAGE_PAYLOADS_UNAVAILABLE",
            });
          return gunzipSync(unwrapPayload(bytes));
        },
      },
      logicalAddressLimitsFor(after.root),
    );
    return new Set(await indexTreeChangedKeys(tree, before.root, after.root));
  } catch (error) {
    if (error.code !== "PAGE_PAYLOADS_UNAVAILABLE") throw error;
    return null;
  }
}

/** Bind each demanded native identity once in this physical operation's
 * existing spool. This is current-manifest work, never a source format or a
 * second persistent document model. Decoded facts stay on disk between groups. */
export async function bindReadingDependencies({
  progress,
  store,
  database,
  reading,
  manifest,
  semantic,
  previous,
  previousReading,
  page,
  signal,
}) {
  progress?.current(page, "解析阅读行的原生节点引用");
  const resolved = progress?.meter("resolved", { unit: "节点引用" });
  database.exec(
    "CREATE TEMP TABLE reading_current_refs(key TEXT PRIMARY KEY,sort BLOB,reference TEXT,resolved INTEGER NOT NULL DEFAULT 0,node TEXT,edgeParent TEXT,edges TEXT) WITHOUT ROWID; " +
      "INSERT INTO reading_current_refs(key) SELECT key FROM reading_shared_current ORDER BY key; " +
      "CREATE TEMP TABLE reading_binding_pages(hash TEXT PRIMARY KEY,bytes BLOB NOT NULL) WITHOUT ROWID",
  );
  const add = database.prepare("INSERT OR IGNORE INTO reading_current_refs(key) VALUES(?)"),
    prior = database.prepare("SELECT value FROM old_reading_delivery WHERE current=1 ORDER BY start"),
    setReference = database.prepare("UPDATE reading_current_refs SET reference=?,resolved=1 WHERE key=?"),
    find = database.prepare("SELECT reference,resolved FROM reading_current_refs WHERE key=?"),
    demandedAt = database.prepare("SELECT reference FROM reading_current_refs WHERE key=? AND node IS NULL"),
    edgeAt = database.prepare("SELECT reference,edgeParent,edges FROM reading_current_refs WHERE key=?"),
    hasNode = database.prepare(
      "SELECT 1 FROM reading_current_refs WHERE reference=? AND node IS NOT NULL LIMIT 1",
    ),
    pageAt = database.prepare("SELECT bytes FROM reading_binding_pages WHERE hash=?"),
    putPage = database.prepare("INSERT INTO reading_binding_pages VALUES(?,?)"),
    nodeAt = database.prepare(
      "SELECT node FROM reading_current_refs WHERE reference=? AND node IS NOT NULL LIMIT 1",
    ),
    putNode = database.prepare("UPDATE reading_current_refs SET node=? WHERE reference=?"),
    putSort = database.prepare("UPDATE reading_current_refs SET sort=? WHERE key=?"),
    putEdges = database.prepare(
      "UPDATE reading_current_refs SET edgeParent=?,edges=? WHERE key=? AND reference=?",
    );
  const priorManifest = await readingPreviousManifest({ store, previousReading, previous, page }),
    unchanged = sameProduct(semantic, previous?.semantic),
    changed = unchanged
      ? null
      : await readingIndexChanges({
          store,
          manifest,
          priorManifest,
          previousSemantic: previous?.semantic,
          page,
          signal,
        }),
    bind = (key, reference) => {
      add.run(key);
      // This old source slice is current. Equal authenticated index subtrees
      // prove its exact reference even when another paragraph changed the
      // document manifest; changed owners and parents still resolve below.
      if (unchanged || (changed && !changed.has(digest(logicalNodeAddress("node", key)))))
        setReference.run(reference, key);
    };
  for (const row of prior.iterate()) {
    signal?.throwIfAborted();
    const deps = JSON.parse(row.value).dependencies;
    for (const entry of deps.shared) {
      bind(entry.key, entry.reference);
    }
    for (const entry of deps.edges ?? []) {
      if (Array.isArray(entry)) continue;
      bind(entry.key, entry.reference);
      if (entry.parent !== null) {
        bind(entry.parent, entry.parentReference);
      }
    }
  }
  // Old receipts already describe every unchanged owner's edge dependency.
  // Only a new semantic leaf needs its native layout owners added here.
  if (!unchanged)
    for (const frame of database
      .prepare("SELECT value FROM reading_delivery_frames ORDER BY ordinal")
      .iterate()) {
      const current = JSON.parse(frame.value);
      if (current.reused && previous?.deliverySegments) continue;
      const page = await readStoredLogicalRange(store, current.layout, signal);
      for (const { value } of page.rows) add.run(value.key);
    }
  for (const { key } of database
    .prepare("SELECT key FROM reading_current_refs WHERE sort IS NULL ORDER BY key")
    .iterate())
    putSort.run(Buffer.from(digest(logicalNodeAddress("node", key)), "hex"), key);
  database.exec(
    "CREATE INDEX reading_current_refs_sort ON reading_current_refs(sort); CREATE INDEX reading_current_refs_body ON reading_current_refs(reference)",
  );
  const resolve = async (keys) => {
    signal?.throwIfAborted();
    const found = await reading.resolve(keys.map((key) => logicalNodeAddress("node", key)));
    for (const key of keys)
      setReference.run(found.get(logicalNodeAddress("node", key))?.reference ?? null, key);
    resolved?.add(keys.length);
  };
  const next = database.prepare(
    "SELECT key,sort FROM reading_current_refs WHERE resolved=0 AND sort>? ORDER BY sort LIMIT ?",
  );
  let after = Buffer.alloc(0);
  for (;;) {
    const rows = next.all(after, batchSize);
    if (!rows.length) break;
    await resolve(rows.map(({ key }) => key));
    after = rows.at(-1).sort;
  }
  const raw = async (hash) => {
      signal?.throwIfAborted();
      const bytes = await store.get(hash);
      if (!bytes) throw Error("Current native descriptor resource is unavailable");
      return gunzipSync(unwrapPayload(bytes));
    },
    indexBytes = async (hash) => {
      const known = pageAt.get(hash);
      if (known) return known.bytes;
      const bytes = await raw(hash);
      putPage.run(hash, bytes);
      return bytes;
    },
    bodies = new IndexTree({ get: indexBytes }, logicalAddressLimitsFor(manifest.bodies.root));
  const save = (reference, node) => {
    if (!node || typeof node.key !== "string" || find.get(node.key)?.reference !== reference)
      throw Error("Current native descriptor differs from its bound identity");
    putNode.run(JSON.stringify(node), reference);
    return node;
  };
  const prepareDescriptors = async (keys) => {
    const demanded = [];
    for (const key of new Set(keys)) {
      const current = demandedAt.get(key);
      if (current?.reference)
        demanded.push({ reference: current.reference, sort: digest(current.reference) });
    }
    demanded.sort((a, b) => (a.sort < b.sort ? -1 : a.sort > b.sort ? 1 : 0));
    for (let at = 0; at < demanded.length; at += batchSize) {
      signal?.throwIfAborted();
      const batch = demanded.slice(at, at + batchSize),
        locations = await bodies.getMany(
          manifest.bodies.root,
          batch.map(({ sort }) => sort),
        ),
        pages = new Map();
      for (const { reference, sort } of batch) {
        if (hasNode.get(reference)) continue;
        if (reference === manifest.root) {
          save(reference, JSON.parse(await raw(reference)));
          continue;
        }
        const location = locations.get(sort);
        if (typeof location === "string") save(reference, JSON.parse(await raw(location)));
        else if (Array.isArray(location)) {
          const [body, slot, count] = location;
          let group = pages.get(body);
          if (!group) pages.set(body, (group = { count, slots: new Map() }));
          group.slots.set(slot, reference);
        } else throw Error("Current native descriptor has no body location");
      }
      // One bounded body range serves all requested slots on that page. Other
      // descriptors in the page are neither decoded nor added to the spool.
      for (const [body, group] of pages) {
        const slots = [...group.slots.keys()];
        for await (const { value, ordinal } of logicalRangeRows(
          { file: logicalAddressFile(body), digest: body, count: group.count, extent: group.count },
          (ref) => readStoredLogicalRange(store, ref, signal),
          { from: Math.min(...slots), to: Math.max(...slots) + 1, signal },
        )) {
          const reference = group.slots.get(ordinal);
          if (reference) save(reference, JSON.parse(value));
        }
      }
    }
  };
  const descriptor = async (authority) => {
    if (authority.node) return authority.node;
    const cached = nodeAt.get(authority.reference);
    if (cached) return (authority.node ??= JSON.parse(cached.node));
    return save(authority.reference, await reading.descriptor(authority));
  };
  const scoped = Object.create(reading);
  scoped.authorities = async (keys) => {
    const wanted = [...new Set(keys)],
      missing = [];
    for (const key of wanted) {
      const current = find.get(key);
      if (!current?.resolved) {
        add.run(key);
        missing.push(key);
      }
    }
    // A genuine changed parent can first appear after its current descriptor
    // is inspected. Resolve only that new demand, retaining exact authority.
    for (let at = 0; at < missing.length; at += batchSize) await resolve(missing.slice(at, at + batchSize));
    const result = new Map();
    for (const key of wanted) {
      const current = find.get(key);
      if (current?.reference) result.set(key, { reference: current.reference });
    }
    return result;
  };
  scoped.prepareDescriptors = prepareDescriptors;
  progress?.current(page, "核对正文与阅读位置的绑定");
  scoped.preparePositions = await bindReadingPositions({
    store,
    database,
    manifest,
    previous,
    priorManifest,
    get: indexBytes,
    signal,
  });
  scoped.descriptor = descriptor;
  scoped.edges = async (key, authority, parentAuthority, position) => {
    authority ??= (await scoped.authorities([key])).get(key);
    if (!authority) throw Error("Current native edge has no source authority");
    const value = await descriptor(authority);
    if (
      value.parent !== null &&
      (!parentAuthority || (await descriptor(parentAuthority)).key !== value.parent)
    )
      parentAuthority = (await scoped.authorities([value.parent])).get(value.parent);
    if (parentAuthority) await descriptor(parentAuthority);
    const current = edgeAt.get(key),
      parent = parentAuthority?.reference ?? null;
    if (current?.reference === authority.reference && current.edges !== null && current.edgeParent === parent)
      return JSON.parse(current.edges);
    const result = await reading.edges(key, authority, parentAuthority, position);
    putEdges.run(parent, JSON.stringify(result), key, authority.reference);
    return result;
  };
  return scoped;
}
