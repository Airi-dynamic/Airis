import sharp from "sharp";
import {
  encodeNativeDerivedRaster,
  decodeNativeDerivedRaster,
  nativeDerivedRasterRecipe,
} from "./minimap-native-derived-raster.mjs";
import { nativeAreaKernel, nativeAreaIdentity, reduceNativeArea } from "./native-area-kernel.mjs";
import { gunzipSync } from "node:zlib";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import {
  nativeAreaPrefix,
  accumulateNativeAreaRow,
  quantizeNativeAreaRow,
  createNativeAreaSampling,
} from "../../../src/shared/minimap/minimap-area-sampling.mjs";

export const NATIVE_PYRAMID_VERSION = "piecewise-premultiplied-srgb-area/1";
export const nativePyramidRawBytes = 2 * 1024 ** 2;
const MAX_RAW_BYTES = nativePyramidRawBytes,
  MAX_PREFIX_HEIGHT = Math.floor(0xffffffff / 65025);

/** Each fine tile owns one source interval. Halos are never counted twice.
 * Outside the document retain its captured outer halo, then extend its nearest
 * real sample. No arbitrary transparent/background color is invented. All
 * coordinates in the plan are relative to the target's own content anchor. */
export function nativePyramidPlan({ tiles, total, from, span, divisor, height }) {
  if (!tiles.length || !(divisor > 0) || !(height > 0) || !(span > 0))
    throw Error("Invalid native pyramid target");
  const first = tiles[0],
    last = tiles.at(-1),
    start = -divisor,
    end = start + height * divisor;
  const plan = [];
  const append = (tile, a, b) => {
    if (b > a)
      plan.push({
        digest: tile.digest,
        from: a,
        to: b,
        imageTop: tile.imageTop - from,
        imageSpan: tile.imageSpan,
      });
  };
  if (from + start < 0) append(first, start, Math.min(end, -from));
  let low = 0,
    high = tiles.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (tiles[mid].top + tiles[mid].height <= from + start) low = mid + 1;
    else high = mid;
  }
  for (let i = low; i < tiles.length && tiles[i].top < from + end; i++) {
    const tile = tiles[i];
    append(tile, Math.max(start, tile.top - from), Math.min(end, tile.top + tile.height - from));
  }
  if (from + end > total) append(last, Math.max(start, total - from), end);
  let covered = start;
  for (const row of plan) {
    if (Math.abs(row.from - covered) > 1e-7 * Math.max(1, divisor))
      throw Error("Non-contiguous canonical source coverage");
    covered = row.to;
  }
  if (Math.abs(covered - end) > 1e-7 * Math.max(1, divisor))
    throw Error("Incomplete canonical source coverage");
  return plan;
}

/** A Uint32 prefix stores exact sums of byte RGB*alpha and alpha for each
 * column. The independent height bound prevents overflow even for width=1.
 * Fractional owner cuts are integrated before converting to straight alpha. */
export function nativePyramidPrefix(data, width, height) {
  if (
    data.length !== width * height * 4 ||
    data.length > MAX_RAW_BYTES ||
    width < 1 ||
    height < 1 ||
    height > MAX_PREFIX_HEIGHT
  )
    throw Error("Invalid canonical source pixels");
  const stride = width * 4;
  if (nativeAreaKernel && Buffer.isBuffer(data))
    return { prefix: nativeAreaKernel.prefix(data, width, height), width, height, stride };
  return nativeAreaPrefix(data, width, height);
}

/** Direct fine -> target reduction: no recursively blurred intermediate tier.
 * Streaming rows keep only one decoded fine tile/prefix, one floating row and
 * one bounded output tile. X is already at the delivered physical pixel width. */
export function createNativePyramidReducer(prefix) {
  const nativePyramidPrefix = prefix;
  return async function reduceNativePyramid({
    plan,
    width,
    height,
    divisor,
    sourceDivisor,
    load,
    signal,
    onMemory = () => {},
  }) {
    if (!(sourceDivisor > 0) || divisor < sourceDivisor || width * height * 4 > MAX_RAW_BYTES)
      throw Error("Invalid native pyramid reduction");
    if (nativeAreaKernel)
      return reduceNativeArea(
        { plan, width, height, divisor, sourceDivisor, load, signal, onMemory },
        nativePyramidPrefix,
      );
    const stride = width * 4,
      output = Buffer.alloc(stride * height),
      sums = new Float64Array(stride);
    let currentIndex = 0;
    const cache = {};
    for (let y = 0; y < height; y++) {
      signal?.throwIfAborted();
      sums.fill(0);
      const from = -divisor + y * divisor,
        to = from + divisor;
      let cursor = from;
      while (cursor < to - 1e-10 * Math.max(1, divisor)) {
        while (
          currentIndex < plan.length - 1 &&
          plan[currentIndex].to <= cursor + 1e-10 * Math.max(1, divisor)
        )
          currentIndex++;
        const part = plan[currentIndex],
          end = Math.min(to, part.to);
        if (end <= cursor) throw Error("Native pyramid source made no progress");
        if (cache.digest !== part.digest) {
          // Drop prior native buffers before awaiting another tile's decode.
          delete cache.source;
          const decoded = await load(part.digest);
          if (decoded.width !== width) throw Error("Canonical source width differs from target");
          cache.source = nativePyramidPrefix(decoded.data, decoded.width, decoded.height);
          cache.digest = part.digest;
          onMemory({
            sourceRawBytes: decoded.data.length,
            prefixBytes: cache.source.prefix.byteLength,
            outputRawBytes: output.length,
            rowBytes: sums.byteLength,
          });
        }
        const startPixel = (cursor - part.imageTop) / sourceDivisor,
          endPixel = (end - part.imageTop) / sourceDivisor;
        if (
          Math.abs(cache.source.height * sourceDivisor - part.imageSpan) >
          1e-7 * Math.max(1, part.imageSpan)
        )
          throw Error("Canonical source geometry differs from pixels");
        accumulateNativeAreaRow(sums, cache.source, startPixel, endPixel, sourceDivisor);
        cursor = end;
      }
      quantizeNativeAreaRow(sums, output, y * stride, divisor);
    }
    return output;
  };
}
export const reduceNativePyramid = createNativePyramidReducer(nativePyramidPrefix);

/** Codec only: geometry/filtering stay in the explicit source-coordinate
 * reducer. Images remain in CAS and are decoded one at a time, never as a page. */
export function createNativePyramidPixels(store, { rawRaster = false } = {}) {
  return {
    async load(digest) {
      const stored = await store.get(digest);
      if (!stored) throw Error("Missing canonical minimap image " + digest);
      let bytes = stored;
      if (!rawRaster) {
        const { image } = JSON.parse(gunzipSync(unwrapPayload(stored), { maxOutputLength: 1024 ** 2 }));
        if (typeof image !== "string" || !image.startsWith("data:image/") || !image.includes(";base64,"))
          throw Error("Invalid canonical minimap image");
        bytes = Buffer.from(image.slice(image.indexOf(",") + 1), "base64");
      }
      const derived = await decodeNativeDerivedRaster(bytes);
      if (derived) return derived;
      const { data, info } = await sharp(bytes, { limitInputPixels: MAX_RAW_BYTES / 4, sequentialRead: true })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      if (info.channels !== 4 || data.length > MAX_RAW_BYTES)
        throw Error("Canonical minimap decoder budget exceeded");
      return { data, width: info.width, height: info.height };
    },
    async encodeRaster(data, width, height) {
      if (data.length !== width * height * 4 || data.length > MAX_RAW_BYTES)
        throw Error("Native pyramid encoder budget exceeded");
      return encodeNativeDerivedRaster(data, width, height);
    },
    async encode(data, width, height) {
      if (data.length !== width * height * 4 || data.length > MAX_RAW_BYTES)
        throw Error("Native pyramid encoder budget exceeded");
      const bytes = await sharp(data, { raw: { width, height, channels: 4 } })
        .png({ compressionLevel: 6 })
        .toBuffer();
      return "data:image/png;base64," + bytes.toString("base64");
    },
  };
}

/** Standalone consumers authenticate the same area arithmetic and codec. */
export async function nativeAreaPyramidRecipe() {
  return keyOf(
    NATIVE_PYRAMID_VERSION,
    nativeAreaIdentity,
    reduceNativeArea.toString(),
    sharp.versions,
    await nativeDerivedRasterRecipe(),
    nativePyramidPlan.toString(),
    nativePyramidPrefix.toString(),
    createNativeAreaSampling.toString(),
    reduceNativePyramid.toString(),
    createNativePyramidPixels.toString(),
  );
}
