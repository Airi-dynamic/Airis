import { createMinimapPainter } from "../../../../render/minimap/minimap-painter.mjs";
import { gunzipSync, gzipSync } from "fflate";
// tsconfig 只带 DOM lib；这里声明本 worker 实际用到的作用域成员。
declare const self: {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent) => void) | null;
};
// fflate deliberately omits gzip trailer validation. Verify layout input CRC
// before returning text so malformed sizes cannot silently truncate a page.
const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let bit = 0; bit < 8; bit++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (bytes: Uint8Array) => {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};
let painter: any;
const builders = new Map<string, any>();
// Prepared DOM belongs to one layout job. It has no live nodes/controllers and
// never counts as pixel readiness; eviction simply reruns the native layout.
const preparedLayouts = new Map<string, { scope: string; bytes: Uint8Array }>();
let preparedBytes = 0;
const preparedLimit = 32 * 1024 * 1024;
const removePrepared = (key: string) => {
  const old = preparedLayouts.get(key);
  if (old) preparedBytes -= old.bytes.length;
  preparedLayouts.delete(key);
};
const pending: MessageEvent[] = [];
let draining = false;
async function drain() {
  if (draining) return;
  draining = true;
  try {
    while (pending.length) {
      const { data } = pending.shift()!;
      try {
        if (data.type === "init")
          painter = await createMinimapPainter(
            data.wasm,
            (w: number, h: number) => new OffscreenCanvas(w, h),
          );
        else if (data.type === "decode-tiles") {
          const input = new Uint8Array(data.bytes);
          if (
            data.size > 2 * 1024 * 1024 ||
            input.length < 18 ||
            new DataView(input.buffer, input.byteOffset + input.length - 4, 4).getUint32(0, true) !==
              data.size
          )
            throw Error("Invalid minimap tile pack size");
          const plain = gunzipSync(input);
          if (
            plain.length !== data.size ||
            crc32(plain) !==
              new DataView(input.buffer, input.byteOffset + input.length - 8, 4).getUint32(0, true)
          )
            throw Error("Invalid minimap tile checksum");
          const tiles = painter
            .tiles(plain, data.width, data.blocks)
            .map(({ id, canvas }: any) => ({ id, bitmap: canvas.transferToImageBitmap() }));
          self.postMessage(
            { id: data.id, tiles },
            tiles.map((tile: any) => tile.bitmap),
          );
          continue;
        } else if (data.type === "pack") {
          let bytes = new Uint8Array(data.data);
          if (data.compressed) {
            if (
              data.bytes > 2 * 1024 * 1024 ||
              bytes.length < 4 ||
              new DataView(bytes.buffer, bytes.byteOffset + bytes.length - 4, 4).getUint32(0, true) !==
                data.bytes
            )
              throw Error("Invalid minimap transport size");
            bytes = gunzipSync(bytes);
            if (bytes.length !== data.bytes) throw Error("Truncated minimap pack");
          }
          painter.install(data.key, bytes);
        } else if (data.type === "decode-layout-input") {
          const input = new Uint8Array(data.bytes);
          if (input.length < 18) throw Error("Truncated layout input");
          const bytes = gunzipSync(input);
          if (
            bytes.byteLength !== data.rawBytes ||
            crc32(bytes) !==
              new DataView(input.buffer, input.byteOffset + input.length - 8, 4).getUint32(0, true)
          )
            throw Error("Invalid layout input checksum or length");
          self.postMessage({ id: data.id, text: new TextDecoder().decode(bytes) });
          continue;
        } else if (data.type === "layout-cache-put") {
          const bytes = new TextEncoder().encode(data.text);
          let saved = false;
          removePrepared(data.key);
          if (bytes.length <= 4 * 1024 * 1024) {
            const compressed = gzipSync(bytes, { level: 1 });
            while (preparedBytes + compressed.length > preparedLimit)
              removePrepared(preparedLayouts.keys().next().value!);
            preparedLayouts.set(data.key, { scope: data.scope, bytes: compressed });
            preparedBytes += compressed.length;
            saved = true;
          }
          self.postMessage({ id: data.id, saved, bytes: preparedBytes });
          continue;
        } else if (data.type === "layout-cache-get") {
          const entry = preparedLayouts.get(data.key);
          let text: string | undefined;
          if (entry) {
            preparedLayouts.delete(data.key);
            preparedLayouts.set(data.key, entry);
            text = new TextDecoder().decode(gunzipSync(entry.bytes));
          }
          self.postMessage({ id: data.id, text, bytes: preparedBytes });
          continue;
        } else if (data.type === "layout-cache-clear") {
          for (const [key, entry] of preparedLayouts) if (entry.scope === data.scope) removePrepared(key);
          self.postMessage({ id: data.id, bytes: preparedBytes });
          continue;
        } else if (data.type === "export-pack") {
          const bytes = painter.exportPack(data.key);
          self.postMessage({ id: data.id, bytes }, [bytes.buffer]);
          continue;
        } else if (data.type === "reserve") painter.reserve(data.key, data.ids);
        else if (data.type === "view") painter.prepareView(data.profile);
        else if (data.type === "prepare") painter.prepare(data.profile);
        else if (data.type === "build-start") builders.set(data.header.key, painter.builder(data.header));
        else if (data.type === "build-chunk") {
          const builder = builders.get(data.key);
          if (!builder) throw Error("Pixel build unavailable");
          builder.append(data.y, new Uint8Array(data.pixels));
        } else if (data.type === "build-finish") {
          const builder = builders.get(data.key);
          if (!builder) throw Error("Pixel build unavailable");
          const profile = builder.finish(data.geometry);
          builders.delete(data.key);
          painter.prepare(profile);
          self.postMessage({ id: data.id, profile });
          continue;
        } else if (data.type === "drop") {
          builders.delete(data.key);
          painter.drop(data.key);
        } else if (data.type === "frame") {
          const { canvas, metrics } = painter.render(data.request),
            bitmap = canvas.transferToImageBitmap();
          self.postMessage({ id: data.id, bitmap, metrics }, [bitmap]);
          continue;
        }
        self.postMessage({ id: data.id, ok: true });
      } catch (error) {
        self.postMessage({ id: data.id, error: String(error) });
      }
    }
  } finally {
    draining = false;
  }
}
self.onmessage = (event) => {
  pending.push(event);
  void drain();
};
