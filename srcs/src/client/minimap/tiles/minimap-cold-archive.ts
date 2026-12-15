import { randomUUID } from "../../../shared/random-uuid.mjs";
import { portableIndexCodec } from "../../../shared/search/index-codec.mjs";
import type { compactNativeAreaPrefix } from "../../../shared/minimap/minimap-area-sampling.mjs";
import {
  readPersistentResourceBytes,
  writePersistentResourceBytes,
  validDigestAsync,
} from "../../search/index/cache";
import { MinimapColdWrites } from "./minimap-cold-writes";

type Prefix = ReturnType<typeof compactNativeAreaPrefix>;
const address = (input: string) => portableIndexCodec.keyOf("native-map-cold-area/1", input);
const bytes = (value: ArrayBufferView) => new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
async function digest(value: Uint8Array): Promise<string> {
  if (crypto.subtle)
    try {
      const input =
          value.buffer instanceof ArrayBuffer
            ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
            : new Uint8Array(value),
        result = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
      return [...result].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    } catch {
      /* Keep the same portable SHA-256 identity outside secure contexts. */
    }
  return portableIndexCodec.digest(value);
}

/** Exact derived sources share the existing persistent byte budget and LRU.
 * Their input binds the complete native scene and its owner-local strip grid;
 * the current geometry separately authorizes placement of the restored areas.
 * Keep the capture lifetime: cross-open reuse needs a complete font/resource
 * dependency proof, beyond the currently measured reader font probes.
 * Only one optional write owns buffers at a time; quota/retirement is a miss,
 * never permission to publish a partial or older camera. */
export class MinimapColdArchive {
  private epoch = randomUUID();
  private writing: Promise<void> | undefined;
  private writable = true;
  private writes = new MinimapColdWrites();
  async read(input: string, width: number, height: number, signal: AbortSignal): Promise<Prefix | undefined> {
    signal.throwIfAborted();
    const identity = address(this.epoch + "/" + input);
    if (!this.writes.mayHave(identity)) return;
    const stored = await readPersistentResourceBytes("native-map-cold-area:" + identity);
    signal.throwIfAborted();
    if (!stored || stored.byteLength < 68) return;
    try {
      const body = stored.subarray(64),
        hash = portableIndexCodec.decode(stored.subarray(0, 64));
      if (!/^[a-f0-9]{64}$/u.test(hash) || !(await validDigestAsync(body, hash))) return;
      signal.throwIfAborted();
      const size = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0, true),
        header = JSON.parse(portableIndexCodec.decode(body.subarray(4, 4 + size))),
        count = Math.ceil(height / 256),
        stride = width * (header.mixed ? 4 : 3),
        lowBytes = (height + count) * stride * 2,
        blockBytes = (count + 1) * stride * 4,
        highBytes = header.mixed ? (height + count) * width * 3 : 0;
      if (
        header.version !== 1 ||
        typeof header.mixed !== "boolean" ||
        header.identity !== identity ||
        header.width !== width ||
        header.height !== height ||
        header.littleEndian !== (new Uint8Array(new Uint16Array([1]).buffer)[0] === 1) ||
        (!header.mixed && (!Number.isInteger(header.alpha) || header.alpha < 0 || header.alpha > 255)) ||
        4 + size + lowBytes + blockBytes + highBytes !== body.byteLength
      )
        return;
      let at = 4 + size;
      const prefix = new Uint16Array(body.slice(at, (at += lowBytes)).buffer),
        blocks = new Uint32Array(body.slice(at, (at += blockBytes)).buffer),
        shape = { prefix, blocks, width, height, stride, blockRows: 256 };
      return header.mixed ? { ...shape, high: body.slice(at) } : { ...shape, alpha: header.alpha as number };
    } catch {
      signal.throwIfAborted();
      // An unavailable or retired derivation is rebuilt from authentic input.
    }
  }
  remember(input: string, source: Prefix): void {
    if (this.writing || !this.writable) return;
    const job = this.store(input, source)
      .catch(() => {
        this.writable = false;
      })
      .finally(() => {
        if (this.writing === job) this.writing = undefined;
      });
    this.writing = job;
  }
  private async store(input: string, source: Prefix): Promise<void> {
    const identity = address(this.epoch + "/" + input),
      key = "native-map-cold-area:" + identity,
      high = "high" in source ? source.high : new Uint8Array(),
      header = portableIndexCodec.utf8(
        JSON.stringify({
          version: 1,
          identity,
          width: source.width,
          height: source.height,
          mixed: "high" in source,
          alpha: "alpha" in source ? source.alpha : undefined,
          littleEndian: new Uint8Array(new Uint16Array([1]).buffer)[0] === 1,
        }),
      ),
      envelope = new Uint8Array(
        64 + 4 + header.byteLength + source.prefix.byteLength + source.blocks.byteLength + high.byteLength,
      ),
      body = envelope.subarray(64);
    new DataView(body.buffer, body.byteOffset, body.byteLength).setUint32(0, header.byteLength, true);
    body.set(header, 4);
    let at = 4 + header.byteLength;
    for (const part of [bytes(source.prefix), bytes(source.blocks), high]) {
      body.set(part, at);
      at += part.byteLength;
    }
    envelope.set(portableIndexCodec.utf8(await digest(body)));
    this.writes.add(identity);
    await writePersistentResourceBytes(key, envelope);
    // The existing best-effort writer may return before its IDB transaction.
    // A following read is ordered after that transaction. If storage stalls,
    // stop optional writes instead of accumulating retained source buffers.
    if (!(await readPersistentResourceBytes(key))) this.writable = false;
  }
}
