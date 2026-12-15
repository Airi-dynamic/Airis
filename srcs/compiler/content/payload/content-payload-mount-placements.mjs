import { gunzipSync } from "node:zlib";
import { IndexTree } from "../../index/index-tree.mjs";
import { storeLogicalAddresses } from "../../logical/composition/logical-addresses.mjs";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import {
  logicalAddressFile,
  logicalAddressLimitsFor,
} from "../../../src/shared/logical/logical-addresses.mjs";
import { PAYLOAD_DIRECTORY_LIMITS } from "../../../src/shared/wire/payload-pack.mjs";

/** One current ordinal per local document replaces repeated placement in
 * every row's stable network descriptor. The small scope table uses the same
 * deterministic writer; only changed CAS pages become publication updates. */
export async function preparePayloadMountPlacements({
  store,
  database,
  previous,
  outputs,
  signal,
  localReading = false,
}) {
  if (previous) {
    const tree = new IndexTree(
        {
          get: async (hash) => {
            signal?.throwIfAborted();
            const bytes = await store.get(hash);
            if (!bytes) throw Error("Previous scope placement page is unavailable");
            return gunzipSync(unwrapPayload(bytes));
          },
        },
        logicalAddressLimitsFor(previous.root),
      ),
      pending = [previous.root];
    while (pending.length) {
      const descriptor = pending.pop(),
        node = await tree.inspect({ ...descriptor, layout: previous.root.layout });
      delete outputs[logicalAddressFile(descriptor.ref)];
      if (node.kind === "branch") pending.push(...node.children);
    }
  }
  return storeLogicalAddresses({
    store,
    signal,
    kind: "ordinal",
    limits: PAYLOAD_DIRECTORY_LIMITS,
    entries: (function* () {
      for (const row of database
        .prepare(
          "SELECT document,ordinal FROM scope_placements " +
            (localReading
              ? "WHERE document NOT LIKE 'flow-node:%' AND document NOT LIKE 'shard-node:%' "
              : "") +
            "ORDER BY document",
        )
        .iterate())
        yield [row.document, row.ordinal];
    })(),
    emit(_bytes, hash) {
      const file = logicalAddressFile(hash);
      outputs[file] = hash;
      return file;
    },
  });
}
