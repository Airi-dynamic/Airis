import { fileURLToPath } from "node:url";
import { semanticModuleClosure } from "../../semantic/evidence/semantic-module-closure.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { LogicalOutputCatalog } from "../../logical/storage/logical-output-catalog.mjs";
import { storeLogicalAddresses } from "../../logical/composition/logical-addresses.mjs";
import { logicalAddressFile } from "../../../src/shared/logical/logical-addresses.mjs";
import { PAYLOAD_DIRECTORY_LIMITS, payloadPackAddress } from "../../../src/shared/wire/payload-pack.mjs";
import {
  restorePayloadDirectoryOutputs,
  updateContentPayloadDirectory,
} from "./content-payload-directory.mjs";

/** Placement supplies this generation's actual addresses. The directory owns
 * its own cold/incremental writer, codecs and retained closure; unrelated
 * physical helpers do not invalidate its already completed radix pages. */
export async function prepareContentPayloadDirectory({
  store,
  database,
  locations,
  changes,
  previous,
  physicalOutputs,
  signal,
}) {
  const closure = await semanticModuleClosure(
      ["srcs/compiler/content/payload/content-payload-directory-product.mjs"],
      {
        root: fileURLToPath(new URL("../../../../", import.meta.url)),
        packageLocks: ["srcs/package-lock.json"],
      },
    ),
    implementation = keyOf(
      "payload-directory-producer/1",
      closure.identity,
      process.version,
      process.versions.v8,
      process.versions.zlib,
    );
  let outputs,
    index,
    receipt,
    reused = false,
    updated = false,
    changedRecords = 0;
  if (previous?.implementation === implementation) {
    outputs = await restorePayloadDirectoryOutputs(store, previous.outputs, physicalOutputs, signal);
    if (outputs) {
      try {
        const result = await updateContentPayloadDirectory({
          store,
          database,
          index: previous.index,
          outputs,
          changes,
          signal,
        });
        index = result.index;
        changedRecords = result.changes;
        reused = result.changes === 0;
        updated = !reused;
        if (reused) receipt = previous;
        else if (index) {
          const catalog = await LogicalOutputCatalog.open(store, signal);
          try {
            for (const hash of Object.values(outputs)) catalog.include(hash);
            receipt = { implementation, index, outputs: await catalog.finish() };
          } finally {
            await catalog.dispose();
          }
        }
      } catch (error) {
        if (error.code !== "PAYLOAD_DIRECTORY_UNAVAILABLE") throw error;
        outputs = null;
      }
    }
  }
  if (!outputs) {
    outputs = {};
    const catalog = await LogicalOutputCatalog.open(store, signal);
    try {
      index = await storeLogicalAddresses({
        store,
        signal,
        kind: "payload",
        limits: PAYLOAD_DIRECTORY_LIMITS,
        batchEntries: 2048,
        entries: (function* () {
          for (const location of locations)
            yield [location.hash, payloadPackAddress(logicalAddressFile(location.pack), location)];
        })(),
        emit(_bytes, hash) {
          // Physical lookup pages bootstrap the ordinary integrity channel.
          const name = logicalAddressFile(hash);
          outputs[name] = hash;
          catalog.include(hash);
          return name;
        },
      });
      if (index) receipt = { implementation, index, outputs: await catalog.finish() };
    } finally {
      await catalog.dispose();
    }
  }
  return {
    index,
    outputs,
    receipt,
    work: {
      pageContentDirectoryPages: Object.keys(outputs).length,
      pageContentDirectoryBuilt: Number(!reused && !updated),
      pageContentDirectoryReused: Number(reused),
      pageContentDirectoryUpdated: Number(updated),
      pageContentDirectoryChangedRecords: changedRecords,
    },
  };
}
