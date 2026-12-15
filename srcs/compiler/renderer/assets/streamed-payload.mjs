import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { wrapPayloadChunks } from "../../../scripts/page/payload-script.mjs";
import { logicalTextChunks } from "../../logical/storage/logical-range-writer.mjs";

/** Coalesce small JSON fragments while preserving UTF-8 across surrogate
 * pairs. Neither SQL row count nor complete JSON length grows this buffer. */
export async function* utf8Chunks(parts, signal) {
  let buffer = Buffer.allocUnsafe(65536),
    used = 0;
  for await (const part of parts)
    for (const text of logicalTextChunks(part)) {
      signal?.throwIfAborted();
      const bytes = Buffer.from(text);
      for (let from = 0; from < bytes.length;) {
        const length = Math.min(buffer.length - used, bytes.length - from);
        bytes.copy(buffer, used, from, from + length);
        used += length;
        from += length;
        if (used === buffer.length) {
          yield buffer;
          buffer = Buffer.allocUnsafe(65536);
          used = 0;
        }
      }
    }
  if (used) yield buffer.subarray(0, used);
}

/** Ordinary gzip/script delivery with stream backpressure and one cancellation
 * owner. This changes compiler residency, not the public payload grammar. */
export const storeStreamedPayload = (store, chunks, signal) =>
  pipeline(
    Readable.from(chunks, { objectMode: false, highWaterMark: 65536 }),
    createGzip({ level: 6 }),
    (compressed) => store.putChunks(wrapPayloadChunks(compressed), { signal }),
    { signal },
  );
