import { randomUUID } from "../../../shared/random-uuid.mjs";
import { portableIndexCodec } from "../../../shared/search/index-codec.mjs";
import {
  readPersistentResourceBytes,
  writePersistentResourceBytes,
  validDigestAsync,
} from "../../search/index/cache";
import { createNativeFrameJob, type NativeFrameReply } from "./minimap-native-frame";
import { coldTile, coldTilePlan, type ColdTile } from "./minimap-cold-tiles";
import { MinimapColdWrites } from "./minimap-cold-writes";

export type ColdAreaPreparation = NativeFrameReply & {
  sources: number;
  gaps?: { from: number; to: number }[];
};

/** Output-aligned column integrals, never rounded pixels. Storage shares the
 * existing byte budget; only one tile and its compressed envelope are in IO.
 * The capture lifetime remains private until complete font/resource proof. */
export class MinimapColdArea {
  private epoch = randomUUID();
  private writable = true;
  private writes = new MinimapColdWrites();
  invalidate() {
    // These sums combine multiple fine sources. Retiring one source revokes
    // the old aggregate, while its independent valid native areas survive.
    this.epoch = randomUUID();
    this.writes = new MinimapColdWrites();
  }
  private address(input: string) {
    return "native-map-cold-sums:" + portableIndexCodec.keyOf("native-map-cold-sums/1", this.epoch, input);
  }
  private async read(tile: ColdTile, width: number, signal: AbortSignal): Promise<Float64Array | undefined> {
    signal.throwIfAborted();
    const key = this.address(tile.key);
    if (!this.writes.mayHave(key.slice(-64))) return;
    const stored = await readPersistentResourceBytes(key);
    signal.throwIfAborted();
    if (!stored || stored.byteLength < 129) return;
    const hash = portableIndexCodec.decode(stored.subarray(0, 64));
    try {
      if (
        !/^[a-f0-9]{64}$/u.test(hash) ||
        !(await validDigestAsync(stored.subarray(64), hash)) ||
        portableIndexCodec.decode(stored.subarray(64, 128)) !== key.slice(-64) ||
        stored[128] !== new Uint8Array(new Uint16Array([1]).buffer)[0]
      )
        return;
      const stream = new Blob([stored.subarray(129) as BlobPart])
          .stream()
          .pipeThrough(new DecompressionStream("gzip"), { signal })
          .getReader(),
        size = width * tile.pixels * 4 * 8,
        bytes = new Uint8Array(size);
      let at = 0;
      try {
        for (;;) {
          signal.throwIfAborted();
          const { value, done } = await stream.read();
          if (done) break;
          if (at + value.byteLength > size) return;
          bytes.set(value, at);
          at += value.byteLength;
        }
        if (at === size) return new Float64Array(bytes.buffer);
      } finally {
        await stream.cancel();
      }
    } catch {
      signal.throwIfAborted();
      // Cache retirement, failed codecs and unavailable storage use fine input.
    }
  }
  async remember(tile: ColdTile, area: Float64Array, signal: AbortSignal): Promise<void> {
    if (!this.writable || signal.aborted) return;
    try {
      const packed = new Uint8Array(
          await new Response(
            new Blob([area as BlobPart]).stream().pipeThrough(new CompressionStream("gzip"), { signal }),
          ).arrayBuffer(),
        ),
        record = new Uint8Array(129 + packed.byteLength),
        key = this.address(tile.key);
      record.set(portableIndexCodec.utf8(key.slice(-64)), 64);
      record[128] = new Uint8Array(new Uint16Array([1]).buffer)[0];
      record.set(packed, 129);
      record.set(portableIndexCodec.utf8(portableIndexCodec.digest(record.subarray(64))));
      signal.throwIfAborted();
      this.writes.add(key.slice(-64));
      await writePersistentResourceBytes(key, record);
      if (!(await readPersistentResourceBytes(key))) this.writable = false;
    } catch {
      if (!signal.aborted) this.writable = false;
    }
  }
  async derive(
    tile: ColdTile,
    source: { sourceWidth: number; total: number; geometry: string },
    identity: string,
    signal: AbortSignal,
    getJob: () => ReturnType<typeof createNativeFrameJob>,
  ): Promise<ColdAreaPreparation | undefined> {
    if (tile.plan.level <= 1) return;
    const plan = coldTilePlan(tile.camera, source, identity, Infinity, tile.plan.level - 1);
    if (!plan) return;
    const width = Math.ceil(tile.camera.width * (devicePixelRatio || 1)),
      first = (tile.index * plan.rows - 1) * 2,
      through = first + tile.pixels * 2,
      last = Math.ceil(source.total / (plan.rows * plan.divisor)) - 1,
      gaps: { from: number; to: number }[] = [],
      position = (row: number) => tile.camera.from + ((row - first) / 2) * tile.plan.divisor;
    let job: ReturnType<typeof createNativeFrameJob> | undefined,
      sources = 0;
    for (let cursor = first; cursor < through;) {
      const index = Math.max(0, Math.min(last, Math.floor(cursor / plan.rows))),
        child = coldTile(plan, index, tile.camera),
        area = await this.read(child, width, signal),
        to = index === last ? through : Math.min(through, (index + 1) * plan.rows);
      if (!area) {
        const from = position(cursor),
          previous = gaps.at(-1);
        if (previous?.to === from) previous.to = position(to);
        else gaps.push({ from, to: position(to) });
        cursor = to;
        continue;
      }
      if (!job) {
        job = getJob();
        await job.send({
          type: "start",
          width,
          height: tile.pixels,
          from: tile.camera.from,
          to: tile.camera.to,
          divisor: tile.plan.divisor,
          keepArea: true,
        });
      }
      await job.send(
        {
          type: "append-area",
          area,
          first,
          from: cursor,
          to,
          sourceFrom: index * plan.rows - 1,
          sourceHeight: child.pixels,
        },
        [area.buffer],
      );
      sources++;
      cursor = to;
    }
    if (!job) return;
    return gaps.length ? { gaps, sources } : { ...(await job.send({ type: "finish" })), sources };
  }
}
