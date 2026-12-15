import { gunzipSync } from "fflate";

// Page seeds and catalog packs share the same cancellable native decode.
export async function inflate(bytes: Uint8Array, signal: AbortSignal): Promise<Uint8Array> {
  signal.throwIfAborted();
  if (typeof DecompressionStream !== "undefined") {
    const source = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
    const raw = new Uint8Array(
      await new Response(source.pipeThrough(new DecompressionStream("gzip"), { signal })).arrayBuffer(),
    );
    signal.throwIfAborted();
    return raw;
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  signal.throwIfAborted();
  return gunzipSync(bytes);
}
