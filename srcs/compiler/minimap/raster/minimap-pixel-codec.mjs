import { averagePixelRows } from "../../../render/minimap/minimap-sampling.mjs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { gunzipSync, gzipSync } from "node:zlib";
import sharp from "sharp";
import { unwrapPayload, wrapPayload } from "../../../scripts/page/payload-script.mjs";
import { createMinimapCodec } from "../../../render/minimap/minimap-lz4.mjs";
import { MINIMAP_BLOCK_HEIGHT, validatePixelLevel } from "../../../render/minimap/minimap-pixels.mjs";
const require = createRequire(import.meta.url);
let ready, codecBytes;
// Identity and execution consume the same owned bytes, lazily. A derived
// raster recipe must not hash one WASM file and later execute another read.
export function minimapCodecBytes() {
  return (codecBytes ??= readFile(require.resolve("lz4-wasm/lz4_wasm_bg.wasm")));
}
export function minimapCodec() {
  return (ready ??= minimapCodecBytes().then(createMinimapCodec));
}

/** Old continuous captures are an input adapter, never a hot-path decoder. */
async function* captureRows(capture, store, width) {
  let boundary = 0;
  for (const tile of capture.levels[0]) {
    if (Math.abs(tile.top - boundary) > 0.01) throw Error("Non-contiguous screenshot input");
    const stored = await store.get(tile.digest);
    if (!stored) throw Error("Missing source pixels " + tile.digest);
    const image = JSON.parse(gunzipSync(unwrapPayload(stored))).image;
    const y = Math.round((tile.top * width) / capture.profile.width),
      end = Math.round(((tile.top + tile.height) * width) / capture.profile.width);
    if (end > y) {
      let pipeline = sharp(Buffer.from(image.slice(image.indexOf(",") + 1), "base64")).ensureAlpha();
      if (tile.sampleWidth === width) {
        if (tile.pixelTop !== y || tile.pixelHeight !== end - y)
          throw Error("Global screenshot sample mismatch");
      } else pipeline = pipeline.resize(width, end - y, { fit: "fill", kernel: "lanczos3" });
      const data = await pipeline.raw().toBuffer();
      if (data.length !== width * (end - y) * 4) throw Error("Invalid screenshot sample dimensions");
      yield data;
    }
    boundary = tile.top + tile.height;
  }
  if (Math.abs(boundary - capture.total) > 0.01) throw Error("Incomplete screenshot coverage");
}
async function* decodedRows(level, store, codec) {
  let key = -1,
    pack;
  for (const block of level.blocks) {
    if (block.pack !== key) {
      key = block.pack;
      pack = gunzipSync(await store.get(level.packs[key].digest));
    }
    yield codec.consume(pack.subarray(block.offset, block.offset + block.length), block.rawBytes, (data) =>
      Buffer.from(data),
    );
  }
}

async function* halfRows(rows, width) {
  const stride = width * 4;
  let previous = null;
  for await (const input of rows) {
    const output = Buffer.allocUnsafe(Math.ceil(input.length / stride / 2) * stride + stride);
    let used = 0;
    for (let y = 0; y < input.length; y += stride) {
      const row = input.subarray(y, y + stride);
      if (!previous) {
        previous = Buffer.from(row);
        continue;
      }
      averagePixelRows(previous, row, output, used);
      used += stride;
      previous = null;
    }
    if (used) yield output.subarray(0, used);
  }
  if (previous) yield previous;
}

async function encodeLevel(rows, { width, pixels, total }, store, codec) {
  const level = { width, pixels, total, blocks: [], packs: [] };
  let block = Buffer.allocUnsafe(width * MINIMAP_BLOCK_HEIGHT * 4),
    fill = 0,
    y = 0,
    parts = [],
    packSize = 0,
    packRaw = 0;
  const flush = async () => {
    if (!parts.length) return;
    const data = Buffer.concat(parts),
      packed = gzipSync(data, { level: 6, mtime: 0 });
    const digest = await store.put(packed),
      offline = wrapPayload(packed),
      offlineDigest = await store.put(offline);
    level.packs.push({
      file: "reading-map/" + digest + ".bin",
      digest,
      offline: { file: "reading-map/" + offlineDigest + ".bin", digest: offlineDigest },
      bytes: data.length,
      rawBytes: packRaw,
      wireBytes: packed.length,
    });
    parts = [];
    packSize = packRaw = 0;
  };
  const append = async () => {
    if (!fill) return;
    const input = block.subarray(0, fill),
      compressed = codec.compress(input);
    codec.consume(compressed, fill, (data) => {
      if (!Buffer.from(data).equals(input)) throw Error("Minimap lossless verification failed");
    });
    if (packSize && packSize + compressed.length > 1024 * 1024) await flush();
    const height = fill / (width * 4);
    level.blocks.push({
      y,
      height,
      rawBytes: fill,
      pack: level.packs.length,
      offset: packSize,
      length: compressed.length,
    });
    parts.push(Buffer.from(compressed));
    packSize += compressed.length;
    packRaw += fill;
    y += height;
    fill = 0;
  };
  for await (const data of rows) {
    let cursor = 0;
    while (cursor < data.length) {
      const count = Math.min(block.length - fill, data.length - cursor);
      data.copy(block, fill, cursor, cursor + count);
      cursor += count;
      fill += count;
      if (fill === block.length) await append();
    }
  }
  await append();
  await flush();
  validatePixelLevel(level);
  return level;
}

export async function encodeResidentPixels({ capture, session, emit }) {
  if (!capture.complete) throw Error("Incomplete capture cannot become resident pixels");
  const codec = await minimapCodec(),
    width = capture.profile.sampleWidth ?? capture.levels[0][0]?.sampleWidth ?? 256;
  const identity = {
    codec: "lz4-wasm/0.9.2",
    version: 3,
    width,
    blockHeight: MINIMAP_BLOCK_HEIGHT,
    total: capture.total,
    profile: capture.profile,
    tiles: capture.levels[0].map((t) => [
      t.digest,
      t.top,
      t.height,
      t.sampleWidth,
      t.pixelTop,
      t.pixelHeight,
    ]),
  };
  const cached = await session.node(
    "minimap-resident-pixels",
    1,
    identity,
    [],
    async () => {
      let pixels = Math.max(1, Math.round((capture.total * width) / capture.profile.width));
      const levels = [
        await encodeLevel(
          captureRows(capture, session.store, width),
          { width, pixels, total: capture.total },
          session.store,
          codec,
        ),
      ];
      while (pixels > MINIMAP_BLOCK_HEIGHT) {
        pixels = Math.ceil(pixels / 2);
        levels.push(
          await encodeLevel(
            halfRows(decodedRows(levels.at(-1), session.store, codec), width),
            { width, pixels, total: capture.total },
            session.store,
            codec,
          ),
        );
      }
      return {
        version: 3,
        levels,
        encodedBytes: levels.reduce((n, l) => n + l.packs.reduce((sum, p) => sum + p.bytes, 0), 0),
      };
    },
    {
      restore: async (value) => {
        for (const level of value.levels)
          for (const pack of level.packs)
            for (const ref of [pack, pack.offline]) if (!(await session.store.get(ref.digest))) return false;
        return true;
      },
    },
  );
  for (const level of cached.value.levels)
    for (const pack of level.packs)
      for (const ref of [pack, pack.offline]) await emit(await session.store.get(ref.digest), ref.digest);
  return {
    ...capture,
    ...cached.value,
    profile: { ...capture.profile, dpr: capture.profile.dpr ?? capture.identity?.dpr ?? 1 },
  };
}
