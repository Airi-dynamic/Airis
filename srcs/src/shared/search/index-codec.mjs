import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import { canonical } from "../canonical.mjs";

const encoder = new TextEncoder(),
  decoder = new TextDecoder();
export { canonical };
const utf8 = (value) => encoder.encode(value);
const digest = (value) => bytesToHex(sha256(typeof value === "string" ? utf8(value) : value));

/** Read one position of the fixed-width UTF-16 encoding without allocating it.
 * charCodeAt preserves individual code units, including unpaired surrogates. */
export function utf16KeyDigit(key, index) {
  const end = key.length * 4;
  if (index === end) return "!";
  if (!Number.isInteger(index) || index < 0 || index >= end) return undefined;
  return "0123456789abcdef"[(key.charCodeAt(Math.floor(index / 4)) >>> (12 - (index % 4) * 4)) & 15];
}

const encodeKey = (key) => {
  let result = "";
  for (let i = 0; i < key.length; i++) result += key.charCodeAt(i).toString(16).padStart(4, "0");
  return result + "!";
};

export const portableIndexCodec = {
  canonical,
  digest,
  keyOf: (...values) => digest(canonical(values)),
  byteLength: (value) => utf8(value).length,
  encodeKey,
  encodeKeyDigit: utf16KeyDigit,
  encodeKeyDigitFor: encodeKey,
  utf8,
  decode: (bytes) => decoder.decode(bytes),
  allocate: (size) => new Uint8Array(size),
  base64: (bytes) => {
    let binary = "";
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
  },
  unbase64: (text) => {
    const binary = atob(text),
      bytes = new Uint8Array(binary.length);
    // A string iterator plus Uint8Array.from's mapper creates per-byte work
    // for every bounded resource window. Copy the same decoded code units
    // directly; atob retains the existing Base64 acceptance and errors.
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return bytes;
  },
};
