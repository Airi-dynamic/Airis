import { keyOf } from "../../storage/content-identity.mjs";
import { logicalMountGroupRows } from "../../logical/composition/logical-mount-groups.mjs";
import { logicalOutputEntries } from "../../logical/storage/logical-output-entries.mjs";
import { logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";
import { readStoredLogicalRange } from "../../logical/storage/logical-range-store.mjs";
import {
  logicalAddressFile,
  logicalAddressValueValid,
} from "../../../src/shared/logical/logical-addresses.mjs";
import { gunzipSync } from "node:zlib";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { payloadMountGroupValid } from "../../../src/shared/wire/payload-mount-group.mjs";

/** Stage current group inputs before physical placement. Only a new or changed
 * group visits its member directory, and only unplaced members acquire affinity.
 * The first current group owns shared members; retained packs never move. */
export async function stagePayloadMountGroups({ store, reference, scopes, previous, refs, signal }) {
  if (!reference && !scopes) return null;
  const database = refs.database;
  database.exec(
    "CREATE TABLE old_mount_groups(key TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID; " +
      "CREATE TABLE source_mount_groups(ordinal INTEGER PRIMARY KEY,key TEXT NOT NULL UNIQUE,input TEXT NOT NULL,value TEXT NOT NULL); " +
      "CREATE TABLE scope_placements(document TEXT PRIMARY KEY,ordinal INTEGER NOT NULL) WITHOUT ROWID; " +
      "CREATE TABLE reading_scopes(document TEXT PRIMARY KEY,start INTEGER NOT NULL,end INTEGER NOT NULL,value TEXT NOT NULL) WITHOUT ROWID; " +
      "CREATE INDEX reading_scope_start ON reading_scopes(start)",
  );
  const putOld = database.prepare("INSERT INTO old_mount_groups VALUES(?,?)"),
    getOld = database.prepare("SELECT value FROM old_mount_groups WHERE key=?"),
    put = database.prepare("INSERT INTO source_mount_groups(key,input,value) VALUES(?,?,?)"),
    findPlacement = database.prepare("SELECT ordinal FROM scope_placements WHERE document=?"),
    putPlacement = database.prepare("INSERT INTO scope_placements VALUES(?,?)");
  const includePlacement = (group) => {
    for (const [key, placement] of [
      [group.document, group.placement],
      ["flow:" + group.document, group.flowPlacement],
    ]) {
      if (!placement) continue;
      if (!group.document || !logicalAddressValueValid("ordinal", placement.ordinal))
        throw Error("Reading scope has an invalid current placement");
      const prior = findPlacement.get(key);
      if (prior && prior.ordinal !== placement.ordinal)
        throw Error("Reading scope has conflicting current placements");
      if (!prior) putPlacement.run(key, placement.ordinal);
    }
  };
  if (scopes) {
    const putScope = database.prepare("INSERT INTO reading_scopes VALUES(?,?,?,?)");
    for await (const { value } of logicalRangeRows(
      scopes,
      (ref) => readStoredLogicalRange(store, ref, signal),
      { signal },
    )) {
      includePlacement(value);
      const flow = value.flowPlacement;
      if (flow)
        putScope.run(value.document, flow.ordinal, flow.ordinal + flow.content.count, JSON.stringify(value));
    }
  }
  let oldEntries = false;
  if (previous) {
    try {
      for await (const { value } of logicalRangeRows(
        previous.entries,
        (ref) => readStoredLogicalRange(store, ref, signal),
        { signal },
      ))
        putOld.run(value.key, JSON.stringify(value));
      oldEntries = true;
    } catch (error) {
      if (error.code !== "LOGICAL_RANGE_UNAVAILABLE") throw error;
      database.exec("DELETE FROM old_mount_groups");
    }
  }
  let ordinal = 0,
    previousMembership;
  for await (const group of logicalMountGroupRows(store, reference, signal)) {
    includePlacement(group);
    const { placement: _placement, flowPlacement: _flowPlacement, ...stable } = group;
    if (!group.document && group.textLayout) {
      const { from: _from, ...textLayout } = group.textLayout;
      stable.textLayout = textLayout;
    }
    const parts = ["payload-mount-group/1", group.root, group.outputs];
    if (group.document) parts.push(group.document);
    if (group.textLayout) {
      parts.push(group.textLayout.record);
      if (group.textLayout.root) parts.push({ textLayoutRoot: group.textLayout.root });
    }
    if (group.metadataOnly) parts.push({ metadataOnly: true });
    // Global placement belongs to the current page's scope index. A global
    // formatting row gets its current start from the selected layout row.
    const membership = keyOf(...parts);
    if (group.textLayout)
      parts.push({
        ...(group.document ? { from: group.textLayout.from } : {}),
        extent: group.textLayout.extent,
      });
    const input = keyOf(...parts),
      old = getOld.get(group.key);
    put.run(group.key, input, JSON.stringify({ ...stable, membership }));
    ordinal++;
    // Several layout rows can belong to one complete prose owner. They keep
    // their own navigation keys, but the same resource closure needs affinity
    // only once. Retain one adjacent input, not a book-sized closure cache.
    if (membership === previousMembership) continue;
    previousMembership = membership;
    // Affinity is about changed source membership, independent of the current
    // pack implementation. An implementation update alone never replays old
    // group closures or asks to rearrange their healthy physical bytes.
    const prior = old && JSON.parse(old.value);
    if (prior && (prior.membership ?? prior.input) === membership) {
      if (prior.files.every((hash) => refs.retainsPhysical(hash))) continue;
      // The component did not change, but a sparse old physical container may
      // have released some of its members. Its existing complete descriptor
      // already names that closure; recover affinity without reopening source
      // output pages or interpreting any logical subtree.
      const bytes = await store.get(prior.body);
      let descriptor;
      if (bytes) {
        try {
          descriptor = JSON.parse(gunzipSync(unwrapPayload(bytes)));
        } catch (error) {
          if (!(error instanceof SyntaxError) && !error.code?.startsWith("Z_")) throw error;
        }
      }
      if (
        payloadMountGroupValid(descriptor) &&
        descriptor.complete &&
        descriptor.key === group.key &&
        descriptor.root === group.root &&
        descriptor.document === group.document
      ) {
        for (const [hash] of descriptor.members) refs.mount(hash, ordinal);
        continue;
      }
    }
    refs.mount(group.root, ordinal);
    if (group.document) refs.mount(group.document, ordinal);
    for await (const [name, hash] of logicalOutputEntries(store, group.outputs, signal))
      if (name === logicalAddressFile(hash)) refs.mount(hash, ordinal);
  }
  return { oldEntries };
}
