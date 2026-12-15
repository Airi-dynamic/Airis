import { canonical, digest, keyOf } from "../storage/content-identity.mjs";
import { utf16KeyDigit } from "../../src/shared/search/index-codec.mjs";
const encodeKey = (key) => Buffer.from(key, "utf16le").swap16().toString("hex") + "!";
export const nativeIndexCodec = {
  canonical,
  digest,
  keyOf,
  byteLength: Buffer.byteLength,
  encodeKey,
  encodeKeyDigit: utf16KeyDigit,
  encodeKeyDigitFor: encodeKey,
  utf8: (text) => Buffer.from(text),
  decode: (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8"),
  allocate: Buffer.allocUnsafe,
  base64: (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"),
  unbase64: (text) => Buffer.from(text, "base64"),
};
