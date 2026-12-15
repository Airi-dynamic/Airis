/** Node encoding of the unchanged direct record wire format. */
import { Buffer } from "node:buffer";
import {
  NAVIGATION_RECORD_MAX_PACK_BYTES,
  navigationRecordLocation,
} from "../../../src/shared/navigation/navigation-record-codec.mjs";
import { wrapPayload, unwrapPayload } from "../../../scripts/page/payload-script.mjs";
const prefix = Buffer.from('airiPayload("');
const suffix = Buffer.from('")\n');
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Browser callers retain the portable encoder; this owned Buffer writes all
 * bytes directly, including native hex decoding without per-byte JS strings. */
export function encodeNavigationRecord(gzip, children) {
  if (!(gzip instanceof Uint8Array) || !gzip.length || !Array.isArray(children))
    throw Error("Invalid navigation record body");
  const links = children.map((child) => navigationRecordLocation(child, { local: true }));
  const length = 16 + gzip.length + links.reduce((sum, child) => sum + (child.pack ? 73 : 41), 0);
  if (length > NAVIGATION_RECORD_MAX_PACK_BYTES) throw Error("Navigation record exceeds pack budget");
  const raw = Buffer.allocUnsafe(length);
  raw.writeUInt32LE(0x41524431, 0);
  raw.writeUInt32LE(length, 4);
  raw.writeUInt32LE(gzip.length, 8);
  raw.writeUInt32LE(links.length, 12);
  raw.set(gzip, 16);
  let at = 16 + gzip.length;
  for (const child of links) {
    raw[at++] = child.pack ? 1 : 0;
    raw.write(child.hash, at, 32, "hex");
    at += 32;
    raw.writeUInt32LE(child.offset, at);
    at += 4;
    raw.writeUInt32LE(child.bytes, at);
    at += 4;
    if (child.pack) {
      raw.write(child.pack, at, 32, "hex");
      at += 32;
    }
  }
  return raw;
}

/** Same canonical wrapper, without copying raw bytes or a template string.
 * The caller can charge parts+raw+two-byte Base64 text+this owned output. */
export function wrapNavigationRecordPack(raw) {
  const size = prefix.length + 4 * Math.ceil(raw.length / 3) + suffix.length;
  const payload = Buffer.allocUnsafe(size);
  prefix.copy(payload);
  payload.write(raw.toString("base64"), prefix.length, size - prefix.length - suffix.length, "ascii");
  suffix.copy(payload, size - suffix.length);
  return payload;
}

/** Exact canonical wrapper recognition avoids encoding and copying the same
 * payload again. Noncanonical inputs retain the ordinary reader's behavior. */
export function unwrapNavigationRecordSource(payload) {
  const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  if (
    bytes.length >= prefix.length + suffix.length &&
    bytes.subarray(0, prefix.length).equals(prefix) &&
    bytes.subarray(bytes.length - suffix.length).equals(suffix)
  ) {
    const body = bytes.toString("utf8", prefix.length, bytes.length - suffix.length);
    const padding = body.endsWith("==") ? 2 : body.endsWith("=") ? 1 : 0;
    if (
      body.length % 4 === 0 &&
      !/[^A-Za-z0-9+/=]/u.test(body) &&
      body.indexOf("=") === (padding ? body.length - padding : -1) &&
      (!padding || (alphabet.indexOf(body[body.length - padding - 1]) & (padding === 2 ? 15 : 3)) === 0)
    )
      return Buffer.from(body, "base64");
  }
  const gzip = unwrapPayload(payload);
  if (!wrapPayload(gzip).equals(bytes)) throw Error("Noncanonical navigation source");
  return gzip;
}
