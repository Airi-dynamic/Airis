import { digest, keyOf } from "../content-identity.mjs";
import { LogicalAddressWriter } from "../../logical/composition/logical-addresses.mjs";
import { nativeResourceDirectory } from "../../symbols/acceptance/native-resource-directory.mjs";
import { DistinctKeySpool } from "../distinct-key-spool.mjs";
import { readStoredLogicalRange } from "../../logical/storage/logical-range-store.mjs";
import { logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";
import { logicalAddressFile } from "../../../src/shared/logical/logical-addresses.mjs";
import {
  PAYLOAD_PACK_MAX_RAW,
  PAYLOAD_PACK_TARGET_RAW,
  PAYLOAD_DIRECTORY_LIMITS,
  payloadPackAddress,
} from "../../../src/shared/wire/payload-pack.mjs";
import { wrapPayload } from "../../../scripts/page/payload-script.mjs";

const unavailable = () =>
  Object.assign(Error("Native program storage is unavailable"), {
    code: "NATIVE_LOGICAL_PROGRAM_UNAVAILABLE",
  });

/** Physical ownership belongs to the completed reference, never the semantic
 * program body. Public shard bodies retain their ordinary loose CAS path;
 * only private IR bytes are grouped, without changing any member's digest. */
export async function storeNativeProgramStorage({ store, body, resources, publicBodies, signal }) {
  const physical = nativeResourceDirectory(store, signal),
    seen = new DistinctKeySpool(store.root, signal),
    locations = new LogicalAddressWriter({
      store,
      signal,
      kind: "payload",
      limits: PAYLOAD_DIRECTORY_LIMITS,
      emit(_bytes, hash) {
        physical.record(hash);
        return logicalAddressFile(hash);
      },
    });
  let buffers = [],
    members = [],
    size = 0;
  const flush = async () => {
      if (!members.length) return;
      signal?.throwIfAborted();
      const pack = await store.put(wrapPayload(Buffer.concat(buffers, size)));
      physical.record(pack);
      for (const member of members)
        await locations.append(
          member.hash,
          payloadPackAddress(logicalAddressFile(pack), { pack, offset: member.offset, bytes: member.bytes }),
        );
      buffers = [];
      members = [];
      size = 0;
      await physical.flush();
    },
    include = async (hash, captured) => {
      if (!(await seen.claim(hash))) return;
      if (publicBodies.has(hash)) {
        physical.record(hash);
        await physical.flush();
        return;
      }
      const bytes = captured ?? (await store.get(hash));
      if (!bytes || digest(bytes) !== hash) throw unavailable();
      const length = Math.ceil(bytes.length / 3) * 3;
      // Exceptional large/empty private fields keep their exact existing
      // object. This storage boundary never paginates a domain component.
      if (!length || length > PAYLOAD_PACK_MAX_RAW) {
        physical.record(hash);
        await physical.flush();
        return;
      }
      if (size + length > PAYLOAD_PACK_MAX_RAW) await flush();
      members.push({ hash, offset: size, bytes: bytes.length });
      buffers.push(bytes);
      if (length > bytes.length) buffers.push(Buffer.alloc(length - bytes.length));
      size += length;
      if (size >= PAYLOAD_PACK_TARGET_RAW) await flush();
    };
  try {
    // The logical directory's own pages must remain readable after their
    // loose copies are retired too. Its checked reader owns these exact bytes.
    const reader = {
      getAuthenticated: async (hash) => {
        const bytes = await (store.getAuthenticated?.(hash) ?? store.get(hash));
        if (!bytes) throw unavailable();
        await include(hash, bytes);
        return bytes;
      },
    };
    for await (const { value } of logicalRangeRows(
      resources,
      (ref) => readStoredLogicalRange(reader, ref, signal),
      { signal },
    ))
      await include(value);
    await flush();
    const index = await locations.finish();
    if (!index) throw unavailable();
    return {
      version: 1,
      format: "native-program-storage/1",
      program: body,
      logical: keyOf(resources),
      index,
      physical: await physical.finish(),
    };
  } finally {
    try {
      await locations.dispose();
    } finally {
      try {
        await seen.dispose();
      } finally {
        await physical.dispose();
      }
    }
  }
}
