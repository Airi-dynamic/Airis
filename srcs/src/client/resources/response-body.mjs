import { PUBLIC_CONFIG } from "../../shared/public-config.ts";

/** Range transports bypass ResourceProvider. Keep its configured deadline
 * across both the HTTP headers and body, without timing out a cached hit. */
export function responseSignal(signal) {
  return AbortSignal.any([signal, AbortSignal.timeout(PUBLIC_CONFIG.reader.search.requestTimeoutMs)]);
}

/** Read a bounded binary response and preserve cancellation at stream boundaries. */
export async function readBoundedBody(response, limit, signal) {
  signal?.throwIfAborted();
  const body = response.body;
  if (!body) throw Error("Missing resource response body");
  const reader = body.getReader(),
    chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      // A cancelled fetch may close a partial stream without rejecting read().
      signal?.throwIfAborted();
      if (done) break;
      size += value.length;
      if (size > limit) throw Error("Resource response exceeds byte budget");
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes;
}
