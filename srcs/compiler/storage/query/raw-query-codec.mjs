/** Lossless storage only, not a language-query identity or delivery format.
 * References authenticate the stored CAS bytes AND the expanded JSON bytes.
 * Legacy raw hashes remain readable and small/incompressible values stay raw. */
import { gzip, gunzip } from "node:zlib";
import { promisify } from "node:util";
import { digest } from "../content-identity.mjs";
import { RAW_OBJECT_ENCODING, missingRawQueryObject, readRawObjectComposition } from "./raw-query-object.mjs";
const compress = promisify(gzip),
  expand = promisify(gunzip);
const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
export const RAW_QUERY_EXPANSION_LIMIT = 64 * 2 ** 20;
export const RAW_QUERY_PAGED_LIMIT = 1024 * 2 ** 20;
const PAGE_BYTES = 8 * 2 ** 20;
export const rawQueryReferenceKey = (ref) => (typeof ref === "string" ? ref : JSON.stringify(ref));
export async function putRawQueryObject(store, value) {
  return putRawQueryBytes(store, Buffer.from(JSON.stringify(value)));
}
export async function putRawQueryBytes(store, value) {
  // Own caller views before gzip or CAS admission yields.
  const captured = Buffer.from(value),
    bytes = captured.buffer === value ? Buffer.from(captured) : captured;
  // Large AST/provider records used to bypass compression entirely. Store
  // fixed-size, independently authenticated pages instead of raising gzip's
  // single-object expansion limit or retaining every compressed page in RAM.
  if (bytes.length > RAW_QUERY_EXPANSION_LIMIT && bytes.length <= RAW_QUERY_PAGED_LIMIT) {
    const pages = [];
    for (let at = 0; at < bytes.length; at += PAGE_BYTES) {
      const page = bytes.subarray(at, at + PAGE_BYTES);
      pages.push({ ref: await putRawQueryBytes(store, page), bytes: page.length });
    }
    const manifest = JSON.stringify({ version: 1, bytes: bytes.length, pages });
    return {
      encoding: "raw-query-pages/1",
      hash: await store.put(manifest),
      plainHash: digest(bytes),
      bytes: bytes.length,
    };
  }
  if (bytes.length >= 16 * 1024 && bytes.length <= RAW_QUERY_EXPANSION_LIMIT) {
    const packed = await compress(bytes, { level: 1 });
    // Save at least 2 KiB and 15%; do not trade read CPU for tiny disk savings.
    if (packed.length + 2048 <= bytes.length && packed.length <= bytes.length * 0.85)
      return {
        encoding: "gzip",
        hash: await store.put(packed),
        plainHash: digest(bytes),
        bytes: bytes.length,
      };
  }
  return store.put(bytes);
}
export async function readRawQueryObject(store, ref) {
  if (ref?.encoding === RAW_OBJECT_ENCODING) return readRawObjectComposition(store, ref, readRawQueryBytes);
  return JSON.parse(await readRawQueryBytes(store, ref));
}
// The page writer above owns this exact wire prefix. During collection a
// manifest can itself be reached by content hash, without its wrapper.
const pagesPrefix = Buffer.from('{"version":1,"bytes":');
export function storedRawQueryPages(bytes) {
  if (
    bytes[0] !== 123 ||
    !bytes.subarray(0, pagesPrefix.length).equals(pagesPrefix) ||
    !bytes.subarray(0, 64).includes(',"pages":[')
  )
    return null;
  return decodeRawQueryPages(bytes).pages;
}
function decodeRawQueryPages(bytes, expected) {
  if (bytes.length > 128 * 1024) throw Error("paged raw query manifest budget exceeded");
  const manifest = JSON.parse(bytes);
  if (
    manifest.version !== 1 ||
    !Number.isSafeInteger(manifest.bytes) ||
    manifest.bytes <= RAW_QUERY_EXPANSION_LIMIT ||
    manifest.bytes > RAW_QUERY_PAGED_LIMIT ||
    (expected !== undefined && manifest.bytes !== expected) ||
    !Array.isArray(manifest.pages) ||
    manifest.pages.length !== Math.ceil(manifest.bytes / PAGE_BYTES) ||
    manifest.pages.some(
      (page, index) =>
        page?.bytes !== Math.min(PAGE_BYTES, manifest.bytes - index * PAGE_BYTES) ||
        !(typeof page.ref === "string"
          ? hash(page.ref)
          : page.ref?.encoding === "gzip" && page.ref.bytes === page.bytes),
    )
  )
    throw Error("invalid paged raw query manifest");
  return manifest;
}
export async function readRawQueryBytes(store, ref) {
  if (ref?.encoding === RAW_OBJECT_ENCODING)
    return Buffer.from(JSON.stringify(await readRawObjectComposition(store, ref, readRawQueryBytes)));
  if (typeof ref === "string") {
    if (!hash(ref)) throw Error("invalid raw query hash");
    const bytes = await store.get(ref);
    if (!bytes) throw missingRawQueryObject("incomplete raw query checkpoint", ref);
    return bytes;
  }
  if (ref?.encoding === "raw-query-pages/1") {
    if (
      !hash(ref.hash) ||
      !hash(ref.plainHash) ||
      !Number.isSafeInteger(ref.bytes) ||
      ref.bytes <= RAW_QUERY_EXPANSION_LIMIT ||
      ref.bytes > RAW_QUERY_PAGED_LIMIT ||
      Object.keys(ref).sort().join() !== "bytes,encoding,hash,plainHash"
    )
      throw Error("invalid paged raw query reference");
    const bytes = await store.get(ref.hash);
    if (!bytes) throw missingRawQueryObject("incomplete paged raw query manifest", ref.hash);
    const manifest = decodeRawQueryPages(bytes, ref.bytes);
    const result = Buffer.allocUnsafe(ref.bytes);
    let at = 0;
    for (const page of manifest.pages) {
      const decoded = await readRawQueryBytes(store, page.ref);
      if (decoded.length !== page.bytes) throw Error("paged raw query length differs");
      decoded.copy(result, at);
      at += decoded.length;
    }
    if (digest(result) !== ref.plainHash) throw Error("paged raw query checksum differs");
    return result;
  }
  if (
    !ref ||
    ref.encoding !== "gzip" ||
    !hash(ref.hash) ||
    !hash(ref.plainHash) ||
    !Number.isSafeInteger(ref.bytes) ||
    ref.bytes < 1 ||
    ref.bytes > RAW_QUERY_EXPANSION_LIMIT ||
    Object.keys(ref).sort().join() !== "bytes,encoding,hash,plainHash"
  )
    throw Error("invalid compressed raw query reference");
  const stored = await store.get(ref.hash);
  if (!stored) throw missingRawQueryObject("incomplete compressed raw query checkpoint", ref.hash);
  const bytes = await expand(stored, { maxOutputLength: ref.bytes });
  if (bytes.length !== ref.bytes || digest(bytes) !== ref.plainHash)
    throw Error("compressed raw query checksum differs");
  return bytes;
}
