import { gunzipSync, gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { semanticModuleClosure } from "../../semantic/evidence/semantic-module-closure.mjs";
import { unwrapPayload, wrapPayload } from "../../../scripts/page/payload-script.mjs";
import { logicalOutputEntries } from "../../logical/storage/logical-output-entries.mjs";
import { storeLogicalRangeEntries } from "../../logical/storage/logical-range-store.mjs";
import { ContentPublicationBuffer } from "../content-publication-buffer.mjs";
import { storeLogicalAddresses } from "../../logical/composition/logical-addresses.mjs";
import { logicalAddressFile } from "../../../src/shared/logical/logical-addresses.mjs";
import {
  PAYLOAD_PACK_MAX_RAW,
  PAYLOAD_DIRECTORY_LIMITS,
  payloadPackAddress,
} from "../../../src/shared/wire/payload-pack.mjs";
import { restorePayloadDirectoryOutputs, updatePayloadIndex } from "./content-payload-directory.mjs";
import {
  PAYLOAD_MOUNT_GROUP_MAX_BYTES,
  payloadMountGroupValid,
} from "../../../src/shared/wire/payload-mount-group.mjs";

/** Hints are private-source products projected onto current physical placement.
 * Healthy groups reuse their receipts without reopening member CAS objects. */
export async function preparePayloadMountGroups({
  store,
  staged,
  previous,
  refs,
  physical,
  physicalOutputs,
  signal,
}) {
  if (!staged) return null;
  // Placement and metadata are separate producers. A change in pack ordering
  // cannot invalidate an unchanged group descriptor; its own actual module
  // closure still owns the format, budget and directory construction rules.
  const { identity: implementation } = await semanticModuleClosure(
    [
      "srcs/compiler/content/payload/content-payload-mount-groups.mjs",
      "srcs/compiler/content/payload/content-payload-mount-staging.mjs",
    ],
    {
      root: fileURLToPath(new URL("../../../../", import.meta.url)),
      packageLocks: ["srcs/package-lock.json"],
    },
  );
  const database = refs.database;
  database.exec(
    "CREATE TABLE mount_groups(key TEXT PRIMARY KEY,input TEXT NOT NULL,body TEXT NOT NULL,value TEXT NOT NULL) WITHOUT ROWID",
  );
  const getOld = database.prepare("SELECT value FROM old_mount_groups WHERE key=?"),
    put = database.prepare("INSERT INTO mount_groups VALUES(?,?,?,?)");
  let outputs =
    staged.oldEntries && previous?.index && previous?.implementation === implementation
      ? await restorePayloadDirectoryOutputs(store, previous.outputs, physicalOutputs, signal)
      : null;
  let built = 0,
    reused = 0,
    complete = 0,
    previousPrepared;
  const descriptors = {},
    publication = new ContentPublicationBuffer(store, { signal });
  for (const row of database
    .prepare("SELECT input,value FROM source_mount_groups ORDER BY ordinal")
    .iterate()) {
    signal?.throwIfAborted();
    const group = JSON.parse(row.value),
      input = row.input,
      membership = group.membership,
      old = outputs && getOld.get(group.key),
      prior = old && JSON.parse(old.value);
    let receipt;
    if (prior?.input === input && prior.files.every((hash) => physical[logicalAddressFile(hash)] === hash)) {
      receipt = prior;
      reused++;
    } else {
      const root = refs.resource(group.root);
      if (!root) throw Error("Mount group root is outside its page payloads");
      const members = [],
        files = new Set(),
        packs = new Set(),
        seen = new Set();
      let bytes = 0,
        wholeBytes = 0,
        bounded = !group.metadataOnly,
        overBudget = false;
      const append = (hash) => {
        if (seen.has(hash)) return;
        seen.add(hash);
        const location = refs.resource(hash);
        if (!location || !Number.isSafeInteger(location.bytes))
          throw Error("Mount group payload has no current physical placement");
        bytes += Math.ceil(location.bytes / 3) * 3;
        const address = location.pack
          ? payloadPackAddress(logicalAddressFile(location.pack), location)
          : logicalAddressFile(hash);
        members.push([hash, address]);
        files.add(location.pack ?? hash);
        if (location.pack && !packs.has(location.pack)) {
          packs.add(location.pack);
          wholeBytes += refs.packBytes(location.pack);
        } else if (!location.pack) wholeBytes += location.bytes;
      };
      let value, retained;
      if (
        previousPrepared?.input !== input &&
        prior &&
        (prior.membership ?? prior.input) === membership &&
        prior.files.every((hash) => physical[logicalAddressFile(hash)] === hash)
      ) {
        const bytes = await store.get(prior.body);
        if (bytes) {
          const candidate = JSON.parse(gunzipSync(unwrapPayload(bytes)));
          if (
            payloadMountGroupValid(candidate) &&
            candidate.key === group.key &&
            candidate.root === group.root &&
            candidate.document === group.document
          )
            retained = candidate;
        }
      }
      if (previousPrepared?.input === input) {
        // Different row keys select the same completed component. Physical
        // membership is independent of the selected row; only the descriptor
        // binding changes. Keep just this adjacent owner's bounded result.
        value = { ...previousPrepared.value, key: group.key };
        for (const hash of previousPrepared.files) files.add(hash);
      } else if (retained) {
        const { placement: _previousPlacement, textLayout: _previousLayout, ...component } = retained;
        value = {
          ...component,
          ...(group.textLayout ? { textLayout: group.textLayout } : {}),
        };
        for (const hash of prior.files) files.add(hash);
      } else {
        append(group.root);
        if (group.document) append(group.document);
        for await (const [name, hash] of logicalOutputEntries(store, group.outputs, signal)) {
          // Media and executable assets retain their own provider and encoding.
          if (name === logicalAddressFile(hash)) append(hash);
          if (bytes > PAYLOAD_MOUNT_GROUP_MAX_BYTES) {
            bounded = false;
            overBudget = true;
            break;
          }
        }
        value = {
          version: 1,
          kind: "payload-mount-group",
          key: group.key,
          root: group.root,
          ...(group.document ? { document: group.document } : {}),
          ...(group.textLayout ? { textLayout: group.textLayout } : {}),
          complete: bounded,
          wholePacks: bounded && wholeBytes <= PAYLOAD_PACK_MAX_RAW,
          members,
        };
      }
      if (overBudget || Buffer.byteLength(JSON.stringify(value)) > PAYLOAD_PACK_MAX_RAW) {
        value = {
          ...value,
          complete: false,
          wholePacks: false,
          members: value.members.slice(0, group.document ? 2 : 1),
        };
        files.clear();
        for (const [hash] of value.members) {
          const location = refs.resource(hash);
          files.add(location.pack ?? hash);
        }
      }
      previousPrepared = { input, value, files: [...files] };
      const body = await publication.append(
        wrapPayload(gzipSync(Buffer.from(JSON.stringify(value)), { level: 6, mtime: 0 })),
      );
      receipt = { key: group.key, input, membership, body, files: [...files], complete: value.complete };
      built++;
    }
    if (receipt.complete) complete++;
    descriptors[logicalAddressFile(receipt.body)] = receipt.body;
    put.run(receipt.key, receipt.input, receipt.body, JSON.stringify(receipt));
  }
  // The spool may refer to this bounded frontier while it is unpublished;
  // no completed index or receipt may do so.
  await publication.flush();
  const current = function* () {
    for (const row of database.prepare("SELECT value FROM mount_groups ORDER BY key").iterate()) {
      signal?.throwIfAborted();
      yield JSON.parse(row.value);
    }
  };
  let index;
  if (outputs) {
    const changes = function* () {
      for (const row of database
        .prepare(
          "SELECT old_mount_groups.key,old_mount_groups.value,mount_groups.body FROM old_mount_groups " +
            "LEFT JOIN mount_groups ON mount_groups.key=old_mount_groups.key",
        )
        .iterate()) {
        const old = JSON.parse(row.value);
        if (old.body !== row.body) {
          delete outputs[logicalAddressFile(old.body)];
          yield [row.key, row.body ?? undefined];
        }
      }
      for (const row of database
        .prepare(
          "SELECT mount_groups.key,mount_groups.body FROM mount_groups LEFT JOIN old_mount_groups " +
            "ON old_mount_groups.key=mount_groups.key WHERE old_mount_groups.key IS NULL",
        )
        .iterate())
        yield [row.key, row.body];
    };
    try {
      index = (
        await updatePayloadIndex({
          store,
          database,
          index: previous.index,
          outputs,
          changes: changes(),
          signal,
        })
      ).index;
    } catch (error) {
      if (error.code !== "PAYLOAD_DIRECTORY_UNAVAILABLE") throw error;
      outputs = null;
    }
  }
  if (!outputs) {
    outputs = {};
    index = await storeLogicalAddresses({
      store,
      signal,
      kind: "reference",
      limits: PAYLOAD_DIRECTORY_LIMITS,
      entries: (function* () {
        for (const row of current()) yield [row.key, row.body];
      })(),
      emit(_bytes, hash) {
        const file = logicalAddressFile(hash);
        outputs[file] = hash;
        return file;
      },
    });
  }
  Object.assign(outputs, descriptors);
  return {
    index,
    outputs,
    receipt: {
      implementation,
      index,
      entries: await storeLogicalRangeEntries(store, current(), signal),
      outputs: await storeLogicalRangeEntries(store, Object.entries(outputs), signal),
    },
    work: {
      pageContentMountGroupsBuilt: built,
      pageContentMountGroupsReused: reused,
      pageContentMountGroupsComplete: complete,
    },
  };
}
