import sharp from "sharp";
import {
  encodeNativeDerivedRaster,
  decodeNativeDerivedRaster,
  nativeDerivedRasterRecipe,
} from "./minimap-native-derived-raster.mjs";
import { gzipSync } from "node:zlib";
import { keyOf } from "../../storage/content-identity.mjs";
import { wrapPayload } from "../../../scripts/page/payload-script.mjs";

const png = { compressionLevel: 3, adaptiveFiltering: true };
export const minimapPyramidRecipe = keyOf("native-minimap-pyramid/1", sharp.versions, png);

export async function resizeMinimapRaster({
  session,
  raster,
  width,
  height,
  sourceHeight,
  before,
  after,
  signal,
}) {
  const node = await session.node(
    "minimap-pyramid-raster",
    1,
    { raster, width, height, sourceHeight, before, after },
    [keyOf(minimapPyramidRecipe, resizeMinimapRaster.toString())],
    async () => {
      const bytes = await session.store.get(raster);
      if (!bytes) throw Error("Missing native minimap raster " + raster);
      // Lanczos needs neighbouring source pixels at an anchor boundary. Keep that
      // finite dependency explicit: an edit only invalidates the adjacent strips.
      sourceHeight ??= (await sharp(bytes).metadata()).height;
      const scale = height / sourceHeight,
        parts = [],
        bands = [];
      for (const [side, tile] of [
        ["before", before],
        ["after", after],
      ])
        if (tile) {
          const pixels = await session.store.get(tile.raster);
          if (!pixels) throw Error("Missing minimap neighbour " + tile.raster);
          const span = Math.min(8, tile.height),
            top = side === "before" ? tile.height - span : 0;
          bands.push({
            side,
            span,
            input: await sharp(pixels).extract({ left: 0, top, width, height: span }).png(png).toBuffer(),
          });
        }
      const leading = bands.find((band) => band.side === "before"),
        trailing = bands.find((band) => band.side === "after"),
        lead = leading?.span ?? 0,
        tail = trailing?.span ?? 0;
      let input = bytes;
      if (lead || tail) {
        if (leading) parts.push({ input: leading.input, left: 0, top: 0 });
        parts.push({ input: bytes, left: 0, top: lead });
        if (trailing) parts.push({ input: trailing.input, left: 0, top: lead + sourceHeight });
        input = await sharp({
          create: { width, height: lead + sourceHeight + tail, channels: 4, background: "#00000000" },
        })
          .composite(parts)
          .png(png)
          .toBuffer();
      }
      const cropTop = Math.round(lead * scale),
        outputHeight = cropTop + height + Math.round(tail * scale);
      let image = await sharp(input)
        .resize(width, outputHeight, { fit: "fill", kernel: "lanczos3" })
        .png(png)
        .toBuffer();
      if (cropTop || outputHeight !== height)
        image = await sharp(image).extract({ left: 0, top: cropTop, width, height }).png(png).toBuffer();
      return { raster: await session.store.put(image), width, height };
    },
    { signal, restore: (value) => session.store.has(value.raster) },
  );
  return node.value;
}

export async function cropMinimapRaster({ session, raster, width, top, height, signal }) {
  const node = await session.node(
    "minimap-pyramid-crop",
    1,
    { raster, width, top, height },
    [keyOf(minimapPyramidRecipe, await nativeDerivedRasterRecipe(), cropMinimapRaster.toString())],
    async () => {
      const bytes = await session.store.get(raster);
      if (!bytes) throw Error("Missing minimap fit raster " + raster);
      const derived = await decodeNativeDerivedRaster(bytes);
      let image;
      if (derived) {
        if (
          derived.width !== width ||
          !Number.isInteger(top) ||
          top < 0 ||
          !Number.isInteger(height) ||
          height < 1 ||
          top + height > derived.height
        )
          throw Error("Invalid native derived raster crop");
        image = await encodeNativeDerivedRaster(
          derived.data.subarray(top * width * 4, (top + height) * width * 4),
          width,
          height,
        );
      } else image = await sharp(bytes).extract({ left: 0, top, width, height }).png(png).toBuffer();
      return { raster: await session.store.put(image), width, height };
    },
    { signal, restore: (value) => session.store.has(value.raster) },
  );
  return node.value;
}

export async function composeMinimapFit({ session, tiles, width, height, signal }) {
  const node = await session.node(
    "minimap-pyramid-fit",
    1,
    { tiles: tiles.map((tile) => [tile.raster, tile.y, tile.height, tile.sourceHeight]), width, height },
    [keyOf(minimapPyramidRecipe, composeMinimapFit.toString(), resizeMinimapRaster.toString())],
    async () => {
      const parts = await Promise.all(
        tiles.map(async (tile, index) => {
          if (!tile.height) return null;
          const neighbour = (entry) => entry && { raster: entry.raster, height: entry.sourceHeight };
          const reduced = await resizeMinimapRaster({
            session,
            raster: tile.raster,
            width,
            height: tile.height,
            sourceHeight: tile.sourceHeight,
            before: neighbour(tiles[index - 1]),
            after: neighbour(tiles[index + 1]),
            signal,
          });
          return { input: await session.store.get(reduced.raster), top: tile.y, left: 0 };
        }),
      );
      const image = await sharp({ create: { width, height, channels: 4, background: "#00000000" } })
        .composite(parts.filter(Boolean))
        .png(png)
        .toBuffer();
      return { raster: await session.store.put(image), width, height };
    },
    { signal, restore: (value) => session.store.has(value.raster) },
  );
  return node.value;
}

export async function encodeMinimapRaster({ session, raster, width, height, signal }) {
  const recipe = keyOf(
    "minimap-webp-delivery/1",
    sharp.versions.webp,
    await nativeDerivedRasterRecipe(),
    encodeMinimapRaster.toString(),
    wrapPayload.toString(),
    process.versions.zlib,
  );
  const node = await session.node(
    "minimap-pyramid-delivery",
    1,
    { raster },
    [recipe],
    async () => {
      const bytes = await session.store.get(raster);
      if (!bytes) throw Error("Missing minimap raster " + raster);
      const derived = await decodeNativeDerivedRaster(bytes);
      if (derived && (derived.width !== width || derived.height !== height))
        throw Error("Native derived raster delivery dimensions differ");
      const input = derived
        ? sharp(derived.data, { raw: { width: derived.width, height: derived.height, channels: 4 } })
        : sharp(bytes);
      const encoded = await input.webp({ lossless: true, effort: 1 }).toBuffer();
      const image = "data:image/webp;base64," + encoded.toString("base64"),
        plain = Buffer.from(JSON.stringify({ image })),
        packed = gzipSync(plain);
      return {
        body: await session.store.put(wrapPayload(packed)),
        inflated: plain.length,
        compressed: packed.length,
      };
    },
    { signal, restore: (value) => session.store.has(value.body) },
  );
  if (
    node.value.inflated > 1024 ** 2 ||
    node.value.compressed > 512 * 1024 ||
    width * height * 4 > 2 * 1024 ** 2
  )
    throw Error("Minimap pyramid tile exceeds the existing decoder budget");
  return node.value;
}
