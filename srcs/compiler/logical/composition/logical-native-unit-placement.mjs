import { gzipSync } from "node:zlib";
import { wrapPayload } from "../../../scripts/page/payload-script.mjs";
import { searchOwnerInsertionId } from "../../../src/shared/search/search-owner-id.mjs";

/** Keep the canonical visibility segment suffix. It is a search locator,
 * not another authored DOM ID or a new generated-owner allocation. */
function placeVisibility(trees, placement) {
  return trees.map((tree) => ({
    ...tree,
    updates: tree.updates.map((update) => {
      const owner = placement.id(update.owner);
      return {
        ...update,
        owner,
        segments: update.segments.map((segment) => ({
          ...segment,
          o: placement.id(segment.o),
          id: segment.id.startsWith(update.owner + ":")
            ? owner + segment.id.slice(update.owner.length)
            : segment.id,
        })),
      };
    }),
  }));
}

/** A native shard retains its raw body and separate canonical owner insertions.
 * Web references change only lexical fields; source cuts use the exact same
 * local UTF-16 offset map. The caller owns the returned public payload body. */
export async function placeNativeUnitDelivery({ store, part, field, placement, signal }) {
  const placed = await placement.field(store, field, signal),
    insertions = part.placement.map(([at, text]) => {
      const owner = searchOwnerInsertionId(text);
      return [
        placed.offset(at),
        owner ? text.replace(' id="' + owner + '"', ' id="' + placement.id(owner) + '"') : text,
      ];
    }),
    rawBytes = Buffer.byteLength(placed.text);
  let body = part.body,
    packedBytes = part.packedBytes;
  if (placed.edits.length) {
    signal?.throwIfAborted();
    const packed = wrapPayload(gzipSync(Buffer.from(placed.text), { level: 6 }));
    body = await store.put(packed);
    packedBytes = packed.length;
  }
  signal?.throwIfAborted();
  return {
    identities: placed.identities,
    part: {
      ...part,
      body,
      rawBytes,
      packedBytes,
      bytes: rawBytes + insertions.reduce((size, [, text]) => size + Buffer.byteLength(text), 0),
      placement: insertions,
      ...(part.edits ? { edits: insertions.map(([at, text]) => ({ at: part.from + at, text })) } : {}),
      owners: part.owners.map(placement.id),
      visibility: placeVisibility(part.visibility, placement),
    },
    offset: placed.offset,
  };
}
