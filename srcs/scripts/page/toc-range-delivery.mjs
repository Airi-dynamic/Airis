import { createHash } from "node:crypto";
import { wrapPayload, unwrapPayload } from "./payload-script.mjs";
import {
  PAYLOAD_PACK_MAX_RAW,
  PAYLOAD_PACK_TARGET_RAW,
  payloadPackAddress,
} from "../../src/shared/wire/payload-pack.mjs";

/** Seal children before serializing their parent. References in the writer's
 * frontier become direct pack addresses, so reading a TOC needs no global
 * physical directory and no self-referential content hashes. */
export function tocRangeDelivery(payloads) {
  let pending = new Map(),
    size = 0;
  const file = (hash) => "toc-ranges/" + hash + ".bin";
  const seal = () => {
    if (!pending.size) return;
    const buffers = [];
    for (const row of pending.values()) {
      buffers.push(row.raw);
      if (row.length > row.raw.length) buffers.push(Buffer.alloc(row.length - row.raw.length));
    }
    const bytes = wrapPayload(Buffer.concat(buffers, size)),
      pack = createHash("sha256").update(bytes).digest("hex"),
      name = file(pack);
    payloads.set(name, bytes);
    for (const row of pending.values())
      for (const ref of row.refs)
        ref.file = payloadPackAddress(name, { pack, offset: row.offset, bytes: row.raw.length });
    pending = new Map();
    size = 0;
  };
  return {
    emit(bytes, hash) {
      if (pending.has(hash)) return file(hash);
      const raw = unwrapPayload(bytes),
        length = Math.ceil(raw.length / 3) * 3;
      if (size >= PAYLOAD_PACK_TARGET_RAW || size + length > PAYLOAD_PACK_MAX_RAW) seal();
      if (length > PAYLOAD_PACK_MAX_RAW) {
        payloads.set(file(hash), bytes);
        return file(hash);
      }
      pending.set(hash, { raw, length, offset: size, refs: [] });
      size += length;
      return file(hash);
    },
    rangeOptions: {
      beforePublish(page) {
        if ((page.children ?? (page.source ? [page.source] : [])).some((ref) => pending.has(ref.digest)))
          seal();
      },
      onReference(ref) {
        pending.get(ref.digest)?.refs.push(ref);
      },
    },
    seal,
  };
}
