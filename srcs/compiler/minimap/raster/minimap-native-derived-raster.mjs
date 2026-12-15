/** Internal fine/derived RGBA. Public delivery stays lossless WebP. */
import { minimapCodec, minimapCodecBytes } from "./minimap-pixel-codec.mjs";
import { createMinimapCodec } from "../../../render/minimap/minimap-lz4.mjs";
import { digest, keyOf } from "../../storage/content-identity.mjs";
const magic = Buffer.from("AIRIRGBA"),
  headerBytes = 24,
  version = 1,
  maximumRawBytes = 2 * 1024 ** 2;
let identity;
export function nativeDerivedRasterRecipe() {
  return (identity ??= (async () =>
    keyOf(
      "native-derived-rgba-lz4/1",
      magic.toString("hex"),
      headerBytes,
      version,
      maximumRawBytes,
      digest(await minimapCodecBytes()),
      createMinimapCodec.toString(),
      minimapCodecBytes.toString(),
      minimapCodec.toString(),
      encodeNativeDerivedRaster.toString(),
      decodeNativeDerivedRaster.toString(),
    ))());
}

/** Header is magic/version/width/height/rawBytes, followed by existing lz4 ABI. */
export async function encodeNativeDerivedRaster(data, width, height) {
  const rawBytes = width * height * 4;
  if (
    !Number.isSafeInteger(width) ||
    width < 1 ||
    !Number.isSafeInteger(height) ||
    height < 1 ||
    !Number.isSafeInteger(rawBytes) ||
    rawBytes > maximumRawBytes ||
    data.length !== rawBytes
  )
    throw Error("Invalid native derived raster pixels");
  const header = Buffer.alloc(headerBytes);
  magic.copy(header);
  header.writeUInt32LE(version, 8);
  header.writeUInt32LE(width, 12);
  header.writeUInt32LE(height, 16);
  header.writeUInt32LE(rawBytes, 20);
  const codec = await minimapCodec(),
    packed = codec.compress(data);
  return Buffer.concat([header, packed]);
}

/** Unknown magic remains an ordinary legacy fine PNG. Never let a borrowed WASM view escape. */
export async function decodeNativeDerivedRaster(bytes) {
  if (bytes.length < magic.length || !bytes.subarray(0, magic.length).equals(magic)) return null;
  if (bytes.length < headerBytes + 5 || bytes.readUInt32LE(8) !== version)
    throw Error("Invalid native derived raster header");
  const width = bytes.readUInt32LE(12),
    height = bytes.readUInt32LE(16),
    rawBytes = bytes.readUInt32LE(20);
  if (width < 1 || height < 1 || rawBytes !== width * height * 4 || rawBytes > maximumRawBytes)
    throw Error("Invalid native derived raster dimensions");
  const codec = await minimapCodec();
  const data = codec.consume(bytes.subarray(headerBytes), rawBytes, (pixels) => Buffer.from(pixels));
  return { data, width, height };
}
