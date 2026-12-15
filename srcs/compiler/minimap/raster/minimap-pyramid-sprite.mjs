import sharp from "sharp";
import { decodeNativeDerivedRaster, nativeDerivedRasterRecipe } from "./minimap-native-derived-raster.mjs";
import { gzipSync } from "node:zlib";
import { keyOf } from "../../storage/content-identity.mjs";
import { wrapPayload } from "../../../scripts/page/payload-script.mjs";
export const minimapSpritePadding = 2,
  minimapSpriteTargetHeight = 1024;
const padding = minimapSpritePadding,
  targetHeight = minimapSpriteTargetHeight;

/** Content-selected leaf boundaries resynchronise after an earlier edit.
 * Packing within each anchored interval never depends on the page offset. */
export function minimapSpriteGroups(tiles, anchors) {
  const positions = [0],
    rows = [];
  for (const [index, tile] of tiles.entries()) {
    rows.push({
      top: positions.at(-1),
      height: tile.height + padding * 2,
      visible: true,
      paint: keyOf(tiles[index - 1]?.raster ?? null, tile.raster, tiles[index + 1]?.raster ?? null),
    });
    positions.push(positions.at(-1) + tile.height + padding * 2);
  }
  const cuts = new Set([0, tiles.length]);
  for (const piece of anchors(rows, positions.at(-1), 1)) {
    let low = 0,
      high = tiles.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (positions[middle] < piece.from) low = middle + 1;
      else high = middle;
    }
    cuts.add(low);
  }
  const boundaries = [...cuts].sort((a, b) => a - b),
    groups = [];
  for (let at = 1; at < boundaries.length; at++) {
    let group = [],
      height = 0;
    for (let index = boundaries[at - 1]; index < boundaries[at]; index++) {
      const tile = tiles[index],
        span = tile.height + padding * 2;
      if (group.length && height + span > targetHeight) {
        groups.push(group);
        group = [];
        height = 0;
      }
      group.push(tile);
      height += span;
    }
    if (group.length) groups.push(group);
  }
  return groups;
}

/** Preserve every native leaf pixel and its own sampling phase. Padding
 * copies edge pixels so Canvas filtering retains the old image-edge clamp. */
export async function composeMinimapSprite({ session, tiles, width, signal, loadPixels, withPixelWork }) {
  const rows = tiles.map((tile) => [tile.raster, tile.height]);
  const node = await session.node(
    "minimap-pyramid-sprite",
    1,
    { width, rows, padding },
    [keyOf(recipe, await nativeDerivedRasterRecipe())],
    async () => {
      let height = 0;
      const sources = rows.map(([, span]) => {
        const source = { sourceTop: height + padding, sourceHeight: span };
        height += span + padding * 2;
        return source;
      });
      // A producer may supply immutable planned pixels directly. The row identity
      // authenticates that plan; no temporary raster needs a storage round trip.
      const stride = width * 4;
      const compose = async () => {
        const imagePixels = Buffer.alloc(stride * height);
        for (const [index, tile] of tiles.entries()) {
          let data;
          if (loadPixels) data = await loadPixels(tile);
          else {
            const bytes = await session.store.get(tile.raster);
            if (!bytes) throw Error("Missing minimap sprite input " + tile.raster);
            const derived = await decodeNativeDerivedRaster(bytes);
            if (derived) {
              if (derived.width !== width || derived.height !== tile.height)
                throw Error("Native derived sprite dimensions differ");
              data = derived.data;
            } else data = await sharp(bytes).ensureAlpha().toColourspace("srgb").raw().toBuffer();
          }
          if (data.length !== stride * tile.height) throw Error("Native sprite pixel dimensions differ");
          const source = sources[index];
          data.copy(imagePixels, source.sourceTop * stride);
          for (let row = 0; row < padding; row++) {
            data.copy(imagePixels, (source.sourceTop - padding + row) * stride, 0, stride);
            data.copy(
              imagePixels,
              (source.sourceTop + source.sourceHeight + row) * stride,
              data.length - stride,
            );
          }
        }
        return imagePixels;
      };
      // Only immutable RGBA and codec scratch survive into the wider encoding
      // queue. Prefix/reducer admission ends before WebP begins.
      const imagePixels = await (withPixelWork ? withPixelWork(compose) : compose());
      const encoded = await sharp(imagePixels, { raw: { width, height, channels: 4 } })
        .webp({ lossless: true, effort: 1 })
        .toBuffer();
      const image = "data:image/webp;base64," + encoded.toString("base64"),
        plain = Buffer.from(JSON.stringify({ image })),
        packed = gzipSync(plain);
      return {
        body: await session.store.put(wrapPayload(packed)),
        width,
        height,
        sources,
        inflated: plain.length,
        compressed: packed.length,
      };
    },
    { signal, restore: (value) => session.store.has(value.body) },
  );
  if (
    node.value.inflated > 1024 ** 2 ||
    node.value.compressed > 512 * 1024 ||
    node.value.width * node.value.height * 4 > 2 * 1024 ** 2
  )
    throw Error("Minimap pyramid tile exceeds the existing decoder budget");
  return node.value;
}

const recipe = keyOf(
  "minimap-pyramid-sprite/1",
  sharp.versions,
  process.versions.zlib,
  padding,
  composeMinimapSprite.toString(),
  wrapPayload.toString(),
);
