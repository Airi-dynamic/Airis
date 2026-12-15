import { averagePixelRows } from "./minimap-sampling.mjs";
import { MINIMAP_BLOCK_HEIGHT, validatePixelLevel, MINIMAP_BUDGET } from "./minimap-pixels.mjs";

/** Streaming counterpart of the build-time encoder. Never retains a full RGBA
 * page; each level keeps one output block and at most one unmatched input row. */
export function createPixelBuilder(header, codec, install) {
  const { key, width } = header;
  const streaming = header.streaming === true;
  const pixels = streaming ? header.pixelLimit : header.pixels;
  let total = streaming ? 1 : header.total;
  if (
    !key ||
    !Number.isInteger(width) ||
    width < 1 ||
    width > 2048 ||
    !Number.isSafeInteger(pixels) ||
    pixels < 1 ||
    !(total > 0)
  )
    throw Error("Invalid pixel build geometry");
  const levels = [],
    states = [],
    stride = width * 4;
  let encodedBytes = 0,
    bufferBytes = 0,
    finished = false;
  // 宽度不变，像素数逐级折半，直到一层只剩一个块。
  for (let count = pixels; ; count = Math.ceil(count / 2)) {
    levels.push({ width, pixels: count, total, blocks: [], packs: [] });
    states.push({ y: 0, fill: 0, buffer: new Uint8Array(stride * MINIMAP_BLOCK_HEIGHT), previous: null });
    bufferBytes += stride * (MINIMAP_BLOCK_HEIGHT + 1);
    if (bufferBytes + codec.heapBytes > MINIMAP_BUDGET.decode)
      throw Error("Pixel build decode budget exceeded");
    if (count <= MINIMAP_BLOCK_HEIGHT) break;
  }

  function flush(index) {
    const state = states[index],
      level = levels[index];
    if (!state.fill) return;
    const rgba = state.buffer.subarray(0, state.fill),
      height = state.fill / stride;
    const encoded = codec.compress(rgba),
      digest = `${key}/${index}/${state.y}`;
    install(digest, encoded);
    level.blocks.push({
      y: state.y,
      height,
      rawBytes: rgba.length,
      pack: level.packs.length,
      offset: 0,
      length: encoded.length,
    });
    level.packs.push({ digest, bytes: encoded.length });
    encodedBytes += encoded.length;
    state.y += height;
    if (index + 1 < levels.length) {
      const next = states[index + 1];
      for (let y = 0; y < rgba.length; y += stride) {
        const row = rgba.subarray(y, y + stride);
        if (!next.previous) next.previous = row.slice();
        else {
          averagePixelRows(next.previous, row, next.buffer, next.fill);
          next.previous = null;
          next.fill += stride;
          if (next.fill === next.buffer.length) flush(index + 1);
        }
      }
    }
    state.fill = 0;
  }
  return {
    append(y, rgba) {
      const state = states[0];
      if (
        finished ||
        y !== state.y ||
        !rgba.length ||
        rgba.length % stride ||
        rgba.length > 2 * 1024 * 1024 ||
        y + rgba.length / stride > pixels
      )
        throw Error("Non-contiguous pixel build chunk");
      // Transport one bounded raster band, while retaining independent 256-row
      // cache blocks. Subarray views avoid copying the band for every message.
      for (let offset = 0; offset < rgba.length; offset += state.buffer.length) {
        const part = rgba.subarray(offset, Math.min(rgba.length, offset + state.buffer.length));
        state.buffer.set(part);
        state.fill = part.length;
        flush(0);
      }
    },
    finish(finalGeometry) {
      const actualPixels = streaming ? finalGeometry?.pixels : pixels;
      if (
        finished ||
        !Number.isSafeInteger(actualPixels) ||
        actualPixels < 1 ||
        actualPixels > pixels ||
        states[0].y !== actualPixels
      )
        throw Error("Incomplete pixel build");
      if (streaming) {
        if (!(finalGeometry.total > 0) || !Number.isFinite(finalGeometry.total))
          throw Error("Invalid final pixel geometry");
        total = finalGeometry.total;
        let needed = 1,
          count = actualPixels;
        while (count > MINIMAP_BLOCK_HEIGHT) {
          count = Math.ceil(count / 2);
          needed++;
        }
        // Higher pending rows never became complete blocks. No unused packs
        // have been installed, and the partial rows can now be released.
        levels.length = needed;
        states.length = needed;
        count = actualPixels;
        for (const level of levels) {
          level.pixels = count;
          level.total = total;
          count = Math.ceil(count / 2);
        }
      }
      finished = true;
      for (let index = 1; index < levels.length; index++) {
        const state = states[index];
        if (state.previous) {
          state.buffer.set(state.previous, state.fill);
          state.fill += stride;
          state.previous = null;
        }
        flush(index);
      }
      for (const level of levels) validatePixelLevel(level);
      states.length = 0;
      return { key, total, levels, encodedBytes, complete: true, bufferBytes };
    },
  };
}
