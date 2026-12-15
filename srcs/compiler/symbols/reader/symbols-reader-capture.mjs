/** Build-only lossless checkpoint before static packing. No published reference,
 * no successful index receipt and no reusable process-local hierarchy handle. */
import { canonical } from "../../storage/content-identity.mjs";

import { hash } from "../symbols-contract.mjs";
// Capture needs the wire contract, not navigation assembly or its themes.
// This also keeps automatic native-reader fingerprints presentation-free.
import { validateRef } from "../../navigation/navigation-protocol.mjs";
import path from "node:path";
import {
  putRawQueryBytes,
  readRawQueryBytes,
  putRawQueryObject,
  readRawQueryObject,
} from "../../storage/query/raw-query-codec.mjs";
import { importRetainedRawPages } from "../../reader/proofs/reader-owned-raw.mjs";
import { isDeferredRaw, deferredRawFromPages } from "../../reader/proofs/reader-raw-pages.mjs";
import { splitReaderTelemetry, restoreReaderTelemetry } from "../../reader/reader-telemetry.mjs";
import {
  importRetainedNormalizedSection,
  validNormalizedSection,
  readNormalizedSection,
} from "../../reader/proofs/reader-normalized-pages.mjs";
import { retainReaderAssemblyInput, readerAssemblyIdentity } from "../../article/reader-assembly-input.mjs";
export const READER_CAPTURE_ABI = "airi-reader-capture/3";
export async function writeReaderCapture(store, { index, features, onWork }) {
  validateRef(index);
  hash(features.context);
  hash(features.toolDigest);
  if (
    !features.abi ||
    !features.sourceIdentities ||
    !features.files ||
    !features.hierarchy ||
    !(Array.isArray(features.raw) || isDeferredRaw(features.raw))
  )
    throw Error("incomplete reader capture");
  const sections = [],
    { semantic, telemetry } = splitReaderTelemetry(features),
    work = { encodedRecords: 0, retainedRecords: 0, retainedPages: 0 };
  for (const [key, value] of Object.entries(semantic)) {
    if (key === "raw") {
      const retained = await importRetainedRawPages(store, value);
      if (retained) {
        sections.push({
          key,
          type: "array",
          records: retained.records,
          pages: retained.pages.map((page) => ({
            ...(typeof page.ref === "string" ? { hash: page.ref } : page.ref),
            bytes: page.bytes,
            records: page.records,
          })),
        });
        continue;
      }
      if (isDeferredRaw(value)) throw Error("deferred reader capture lost owned pages");
    }
    const type = Array.isArray(value) ? "array" : value && typeof value === "object" ? "object" : "value";
    const retained = await importRetainedNormalizedSection(store, value, type);
    if (retained) {
      sections.push({
        key,
        type,
        records: retained.records,
        pages: retained.pages.map((page) => ({
          ...(typeof page.ref === "string" ? { hash: page.ref } : page.ref),
          bytes: page.bytes,
          records: page.records,
        })),
      });
      work.retainedRecords += retained.records;
      work.retainedPages += retained.pages.length;
      continue;
    }
    const records = type === "array" ? value : type === "object" ? Object.entries(value) : [value];
    const pages = [];
    let rows = [],
      bytes = 2;
    const flush = async () => {
      if (!rows.length) return;
      const contents = "[" + rows.join(",") + "]";
      const ref = await putRawQueryBytes(store, contents);
      pages.push({
        ...(typeof ref === "string" ? { hash: ref } : ref),
        bytes: Buffer.byteLength(contents),
        records: rows.length,
      });
      rows = [];
      bytes = 2;
    };
    for (const row of records) {
      const text = canonical(row),
        size = Buffer.byteLength(text);
      if (rows.length && (rows.length >= 128 || bytes + size + 1 > 1024 ** 2)) await flush();
      rows.push(text);
      work.encodedRecords++;
      bytes += size + 1;
    }
    await flush();
    sections.push({ key, type, records: records.length, pages });
  }
  const value = {
    abi: READER_CAPTURE_ABI,
    index,
    context: features.context,
    toolDigest: features.toolDigest,
    adapter: features.abi,
    sections,
  };
  const contents = canonical(value);
  const runtimeEvidence = await putRawQueryObject(store, telemetry);
  await onWork?.({ ...work });
  return {
    abi: READER_CAPTURE_ABI,
    hash: await store.put(contents),
    bytes: Buffer.byteLength(contents),
    index,
    context: value.context,
    toolDigest: value.toolDigest,
    telemetry: runtimeEvidence,
  };
}
async function readCaptureManifest(store, descriptor, { index, context, toolDigest }) {
  validateRef(index);
  hash(context);
  hash(toolDigest);
  if (!["airi-reader-capture/1", "airi-reader-capture/2", READER_CAPTURE_ABI].includes(descriptor?.abi))
    throw Error("incompatible reader capture");
  hash(descriptor.hash);
  const bytes = await store.get(descriptor.hash);
  if (!bytes || bytes.length !== descriptor.bytes) throw Error("reader capture is missing or corrupt");
  const value = JSON.parse(bytes);
  if (
    value.abi !== descriptor.abi ||
    canonical(value.index) !== canonical(index) ||
    canonical(descriptor.index) !== canonical(index) ||
    value.context !== context ||
    descriptor.context !== context ||
    value.toolDigest !== toolDigest ||
    descriptor.toolDigest !== toolDigest ||
    !Array.isArray(value.sections)
  )
    throw Error("reader capture context mismatch");
  return value;
}

const lazyInputs = new WeakMap();
export function lazyReaderCaptureInput(handle) {
  const input = lazyInputs.get(handle);
  if (!input) throw Error("authenticated lazy reader capture required");
  return input;
}
/** Read only the authenticated inventory. A complete body proof may consume
 * this identity without reading answers; a miss performs the full old read.
 * The handle is private, snapshot-bound and usable only under its owner lease. */
export async function openReaderCapture(store, descriptor, expected, { rawOwner, onLoad } = {}) {
  if (descriptor?.abi !== READER_CAPTURE_ABI) return null;
  if (typeof rawOwner !== "string" || !path.isAbsolute(rawOwner))
    throw Error("owned reader cache must be absolute");
  descriptor = structuredClone(descriptor);
  expected = structuredClone(expected);
  const capture = await readCaptureManifest(store, descriptor, expected),
    keys = new Set(),
    descriptions = new Map();
  let rawSection;
  for (const section of capture.sections) {
    if (
      typeof section.key !== "string" ||
      keys.has(section.key) ||
      !["array", "object", "value"].includes(section.type)
    )
      throw Error("invalid reader capture section");
    keys.add(section.key);
    const description = {
      type: section.type,
      records: section.records,
      pages: section.pages?.map((page) => ({
        ref: page.encoding
          ? { encoding: page.encoding, hash: page.hash, plainHash: page.plainHash, bytes: page.bytes }
          : page.hash,
        bytes: page.bytes,
        records: page.records,
      })),
    };
    if (
      !validNormalizedSection(description, section.type) ||
      (section.type === "value" && section.records !== 1)
    )
      throw Error("invalid reader capture section inventory");
    descriptions.set(section.key, description);
    if (section.key === "raw") {
      if (section.type !== "array") throw Error("invalid owned reader raw section");
      rawSection = description;
    }
  }
  if (
    !rawSection ||
    ["abi", "context", "toolDigest", "files", "sourceIdentities", "hierarchy"].some((key) => !keys.has(key))
  )
    throw Error("incomplete reader capture inventory");
  // Runtime evidence is mandatory, though it cannot invalidate semantic body
  // identity. Validate it independently, reading only the small counters
  // section when checking a restored responseEvidence field needs that input.
  const telemetry = await readRawQueryObject(store, descriptor.telemetry),
    shape = Object.fromEntries([...keys].map((key) => [key, undefined]));
  if (keys.has("counters")) shape.counters = {};
  restoreReaderTelemetry(shape, telemetry);
  if (Object.keys(telemetry.counterFields).length) {
    const section = descriptions.get("counters");
    shape.counters = await readNormalizedSection(store, section, section.type);
    restoreReaderTelemetry(shape, telemetry);
  }
  const identity = readerAssemblyIdentity(capture),
    handle = Object.freeze({});
  let pending;
  lazyInputs.set(
    handle,
    Object.freeze({
      identity,
      context: capture.context,
      toolDigest: capture.toolDigest,
      abi: capture.adapter,
      raw: deferredRawFromPages(rawOwner, rawSection),
      load: () =>
        (pending ??= (async () => {
          await onLoad?.();
          try {
            return await readReaderCapture(store, descriptor, expected, { rawOwner });
          } catch (error) {
            throw Object.assign(new Error("retained reader input incomplete: " + error.message), {
              code: "PROOF_INTEGRITY",
            });
          }
        })()),
    }),
  );
  return handle;
}

export async function readReaderCapture(
  store,
  descriptor,
  { index, context, toolDigest },
  { rawOwner } = {},
) {
  // Used only by the completed owned collection proof under its root lease.
  // Default callers and scrub still decode/authenticate every actual raw page.
  if (rawOwner !== undefined && (typeof rawOwner !== "string" || !path.isAbsolute(rawOwner)))
    throw Error("owned reader cache must be absolute");
  const value = await readCaptureManifest(store, descriptor, { index, context, toolDigest });
  const features = {},
    keys = new Set();
  for (const section of value.sections) {
    if (
      typeof section.key !== "string" ||
      keys.has(section.key) ||
      !["array", "object", "value"].includes(section.type) ||
      !Number.isSafeInteger(section.records) ||
      section.records < 0 ||
      !Array.isArray(section.pages)
    )
      throw Error("invalid reader capture section");
    keys.add(section.key);
    if (section.key === "raw" && rawOwner !== undefined) {
      const description = {
        type: "array",
        records: section.records,
        pages: section.pages.map((page) => ({
          ref: page.encoding
            ? { encoding: page.encoding, hash: page.hash, plainHash: page.plainHash, bytes: page.bytes }
            : page.hash,
          bytes: page.bytes,
          records: page.records,
        })),
      };
      if (
        section.type !== "array" ||
        !validNormalizedSection(description, "array") ||
        (value.abi === "airi-reader-capture/1" && section.pages.some((page) => page.encoding))
      )
        throw Error("invalid owned reader raw section");
      features.raw = deferredRawFromPages(rawOwner, description);
      continue;
    }
    const records = [];
    for (const page of section.pages) {
      hash(page.hash);
      if (value.abi === "airi-reader-capture/1" && page.encoding)
        throw Error("legacy reader capture cannot contain encoded pages");
      const data = await readRawQueryBytes(
        store,
        page.encoding
          ? {
              encoding: page.encoding,
              hash: page.hash,
              plainHash: page.plainHash,
              bytes: page.bytes,
            }
          : page.hash,
      );
      if (!data || data.length !== page.bytes) throw Error("reader capture page is missing or corrupt");
      const rows = JSON.parse(data);
      if (!Array.isArray(rows) || rows.length !== page.records || rows.length < 1 || rows.length > 128)
        throw Error("invalid reader capture page count");
      for (const row of rows) records.push(row);
    }
    if (records.length !== section.records) throw Error("reader capture section count mismatch");
    let result;
    if (section.type === "array") result = records;
    else if (section.type === "object") {
      const names = new Set();
      for (const row of records) {
        if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== "string" || names.has(row[0]))
          throw Error("invalid reader capture object");
        names.add(row[0]);
      }
      result = Object.fromEntries(records);
    } else {
      if (records.length !== 1) throw Error("invalid reader capture scalar");
      result = records[0];
    }
    Object.defineProperty(features, section.key, {
      value: result,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  if (features.context !== context || features.toolDigest !== toolDigest || features.abi !== value.adapter)
    throw Error("reader capture identity mismatch");
  const result =
    descriptor.abi === READER_CAPTURE_ABI
      ? restoreReaderTelemetry(features, await readRawQueryObject(store, descriptor.telemetry))
      : features;
  return rawOwner !== undefined && descriptor.abi === READER_CAPTURE_ABI
    ? retainReaderAssemblyInput(result, value)
    : result;
}
