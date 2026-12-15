import sharp from "sharp";
import { minimapSpritePadding, minimapSpriteTargetHeight } from "../raster/minimap-pyramid-sprite.mjs";
import { nativeMinimapDivisors } from "../raster/minimap-native-levels.mjs";

const MiB = 2 ** 20;
/** A second pixel owner can hide asynchronous fine decoding. More owners in
 * one isolate cannot parallelise its synchronous prefix/area kernel. Keep the
 * neighbouring source working sets inside the actual memo when possible. */
export function minimapNodePixelConcurrency({ pieces }, limits) {
  let sourceBytes = 0;
  for (const piece of pieces) {
    const stride = piece.width * 4;
    sourceBytes = Math.max(sourceBytes, stride * piece.height + (piece.height + 1) * stride * 4);
  }
  return Math.max(
    1,
    Math.min(2, limits.delivery, Math.floor(limits.memoBytes / Math.max(1, 2 * sourceBytes))),
  );
}
/** Future Node allocations only. Captured plans/closed Page wrappers and page
 * inputs remain in the command's single Node RSS/page owner. This is a working
 * estimate for the real raster pipeline, not a physical-memory hard limit. */
export function minimapNodeWorkingBytes({ pieces, total, profile, mapWidth, mapHeight }, limits) {
  let fineRaw = 0,
    prefix = 0,
    width = 0;
  for (const piece of pieces) {
    const rowBytes = piece.width * 4,
      raw = rowBytes * piece.height;
    fineRaw = Math.max(fineRaw, raw);
    prefix = Math.max(prefix, (piece.height + 1) * rowBytes * 4);
    width = Math.max(width, piece.width);
  }
  width = Math.max(width, Math.ceil(mapWidth * (profile.dpr ?? 1)));
  const levels = nativeMinimapDivisors({ total, mapHeight, mapWidth, profile }).length;
  const targets = Math.max(1, pieces.length * levels);
  const groups = Math.min(limits.delivery, targets);
  const spriteRaw = Math.min(
    limits.rawBytes,
    Math.max(fineRaw, width * 4 * (minimapSpriteTargetHeight + 2 * minimapSpritePadding)),
  );
  const packetWorking = (raw) => {
    const encodedBytes = 2 * raw,
      base64Bytes = 4 * Math.ceil(encodedBytes / 3);
    // Encoded image, UTF16 data URL, JSON UTF8, gzip and CAS snapshots.
    return encodedBytes + 5 * base64Bytes;
  };
  // The bounded pixel queue owns source/prefix scratch separately. The wider
  // delivery queue retains raw group leaves, composition and codec scratch
  // until delivery, including reuse during a rare encoded-size split.
  const groupBytes = 2 * spriteRaw + packetWorking(spriteRaw);
  const pixelBytes = minimapNodePixelConcurrency({ pieces }, limits) * (fineRaw + prefix + width * 4 * 8);
  const fineBytes = 2 * fineRaw + packetWorking(fineRaw);
  const metadataBytes = 2 * pieces.length * levels * 1024;
  return Math.ceil(
    256 * MiB +
      sharp.cache().memory.max * MiB +
      limits.memoBytes +
      2 * MiB + // authenticated area-summary and branch cache
      metadataBytes +
      pixelBytes +
      groups * Math.max(groupBytes, fineBytes),
  );
}
