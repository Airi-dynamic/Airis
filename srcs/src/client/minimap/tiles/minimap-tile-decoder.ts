/** One decode at a time. Two bounded request buffers may wait on the main thread;
 * inflated text is never retained beside the raster cache. */
function tileThread() {
  const cap = 1024 * 1024;
  const base64 = (value: string) => {
    const native = (Uint8Array as any).fromBase64;
    if (native) return native(value) as Uint8Array;
    const text = atob(value),
      result = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) result[i] = text.charCodeAt(i);
    return result;
  };
  self.onmessage = async (
    event: MessageEvent<{ id: number; bytes?: Uint8Array; embedded?: string; digest?: string }>,
  ) => {
    const { id, embedded, digest } = event.data;
    let bytes = event.data.bytes;
    try {
      if (embedded !== undefined) {
        if (embedded.length > 2 * cap || !digest || !/^[a-f0-9]{64}$/u.test(digest))
          throw Error("Invalid embedded minimap tile");
        const stored = base64(embedded),
          hash = await crypto.subtle.digest("SHA-256", stored as BufferSource);
        if ([...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("") !== digest)
          throw Error("Minimap tile integrity failure");
        const envelope = new TextDecoder().decode(stored).trim();
        if (!envelope.startsWith('airiPayload("') || !envelope.endsWith('")'))
          throw Error("Invalid minimap payload envelope");
        bytes = base64(envelope.slice(13, -2));
      }
      if (!bytes) throw Error("Missing minimap tile bytes");
      if (bytes.byteLength > cap / 2) throw Error("Minimap compressed tile exceeds budget");
      const reader = new Blob([bytes as BlobPart])
        .stream()
        .pipeThrough(new DecompressionStream("gzip"))
        .getReader();
      const parts: Uint8Array[] = [];
      let length = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.length;
        if (length > cap) {
          await reader.cancel();
          throw Error("Minimap inflated tile exceeds budget");
        }
        parts.push(value);
      }
      const plain = new Uint8Array(length);
      let at = 0;
      for (const part of parts) {
        plain.set(part, at);
        at += part.length;
      }
      const { image } = JSON.parse(new TextDecoder().decode(plain));
      const match = typeof image === "string" ? /^data:(image\/(?:png|webp));base64,/.exec(image) : null;
      if (!match) throw Error("Invalid minimap tile");
      const data = base64(image.slice(match[0].length));
      const bitmap = await createImageBitmap(new Blob([data as BlobPart], { type: match[1] }));
      if (bitmap.width * bitmap.height * 4 > 2 * cap) {
        bitmap.close();
        throw Error("Minimap tile raster exceeds budget");
      }
      self.postMessage(
        { id, bitmap, decodeBytes: bytes.byteLength + length * 5 + data.byteLength },
        { transfer: [bitmap] },
      );
    } catch (error) {
      self.postMessage({ id, error: String(error) });
    }
  };
}
export function createMinimapTileDecoder(signal: AbortSignal) {
  const url = URL.createObjectURL(
    new Blob(["(" + tileThread.toString() + ")()"], { type: "text/javascript" }),
  );
  const worker = new Worker(url);
  let next = 0,
    busy = false,
    disposed = false;
  type Job = {
    id: number;
    bytes?: Uint8Array;
    embedded?: string;
    digest?: string;
    resolve: (image: ImageBitmap) => void;
    reject: (error: unknown) => void;
  };
  const queue: Job[] = [];
  let current: Job | undefined;
  let peakBytes = 0;
  const pump = () => {
    if (busy || disposed) return;
    current = queue.shift();
    if (!current) return;
    busy = true;
    worker.postMessage(
      { id: current.id, bytes: current.bytes, embedded: current.embedded, digest: current.digest },
      current.bytes ? [current.bytes.buffer] : [],
    );
  };
  const dispose = (error: unknown) => {
    disposed = true;
    worker.terminate();
    URL.revokeObjectURL(url);
    current?.reject(error);
    for (const job of queue) job.reject(error);
    queue.length = 0;
  };
  worker.onmessage = (event) => {
    const { id, bitmap, error, decodeBytes } = event.data;
    const job = current;
    if (!job || job.id !== id || disposed) {
      bitmap?.close();
      return;
    }
    peakBytes = Math.max(peakBytes, decodeBytes || 0);
    error ? job.reject(Error(error)) : job.resolve(bitmap);
    current = undefined;
    busy = false;
    pump();
  };
  worker.onerror = (event) => {
    event.preventDefault();
    dispose(Error(event.message));
  };
  signal.addEventListener(
    "abort",
    () => dispose(signal.reason ?? new DOMException("Aborted", "AbortError")),
    { once: true },
  );
  const submit = (input: { bytes?: Uint8Array; embedded?: string; digest?: string }) =>
    new Promise<ImageBitmap>((resolve, reject) => {
      if (disposed || signal.aborted) {
        reject(signal.reason ?? Error("Decoder closed"));
        return;
      }
      if (
        (input.bytes?.byteLength ?? 0) > 512 * 1024 ||
        (input.embedded?.length ?? 0) > 2 * 1024 * 1024 ||
        queue.length > 1
      ) {
        reject(Error("Minimap decode queue exceeds budget"));
        return;
      }
      queue.push({ id: ++next, ...input, resolve, reject });
      pump();
    });
  return {
    get peakBytes() {
      return peakBytes;
    },
    decode: (bytes: Uint8Array) => submit({ bytes }),
    decodeEmbedded: (embedded: string, digest: string) => submit({ embedded, digest }),
  };
}
