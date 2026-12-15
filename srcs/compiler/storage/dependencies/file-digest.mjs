import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { digest } from "../content-identity.mjs";

/** Hash byte chunks without retaining their complete contents. The stream's
 * owner controls its descriptor, cancellation and before/after identity checks.
 * @param {AsyncIterable<Buffer>} chunks
 */
export async function digestFileChunks(chunks) {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of chunks) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { hash: hash.digest("hex"), bytes };
}

/** Small payloads keep the existing one-shot path. Large products are hashed
 * with bounded byte buffers; their complete contents never become one Buffer.
 * @param {string} file
 * @param {{size?: number, signal?: AbortSignal}} [options]
 */
export async function fileDigest(file, options = {}) {
  const { size, signal } = options;
  if (size !== undefined && size <= 65536) return digest(await readFile(file, { signal }));
  return (await digestFileChunks(createReadStream(file, { highWaterMark: 65536, signal }))).hash;
}
