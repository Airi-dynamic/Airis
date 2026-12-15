/** Byte/count/binding proof only. This never certifies language-service answers. */
import { digest } from "../../storage/cache/native-digest.mjs";
import { canonical } from "../../../src/shared/canonical.mjs";
import { validateRef } from "../../navigation/navigation-protocol.mjs";
import { readRawQueryBytes } from "../../storage/query/raw-query-codec.mjs";

const sha = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const count = (value) => Number.isSafeInteger(value) && value >= 0;
export function auditBinding(descriptor, { index, delivery, context }) {
  if (!["airi-reader-audit/1", "airi-reader-audit/2"].includes(descriptor?.abi))
    throw Error("incompatible reader audit descriptor");
  if (!sha(descriptor.hash) || !count(descriptor.bytes) || !count(descriptor.records) || !sha(context))
    throw Error("invalid reader audit descriptor");
  validateRef(index);
  validateRef(delivery);
  if (descriptor.context !== context || canonical(descriptor.delivery) !== canonical(delivery))
    throw Error("reader audit does not bind this static delivery");
  return JSON.parse(canonical({ descriptor, expected: { index, delivery, context } }));
}
export function auditPageRef(page) {
  if (
    !sha(page?.hash) ||
    !count(page.bytes) ||
    !Number.isSafeInteger(page.records) ||
    page.records < 1 ||
    page.records > 128
  )
    throw Error("invalid reader audit page count");
  if (
    page.encoding !== undefined &&
    (!["gzip", "raw-query-pages/1"].includes(page.encoding) || !sha(page.plainHash) || page.bytes < 1)
  )
    throw Error("invalid encoded reader audit page");
  return {
    hash: page.hash,
    bytes: page.bytes,
    records: page.records,
    ...(page.encoding !== undefined ? { encoding: page.encoding, plainHash: page.plainHash } : {}),
  };
}
function bytesFor(contents, ref, label) {
  if (!contents || contents.length !== ref.bytes || digest(contents) !== ref.hash)
    throw Error(`reader audit ${label} is missing or corrupt`);
  return contents;
}
export function decodeAuditEnvelope(contents, descriptor, expected) {
  auditBinding(descriptor, expected);
  const value = JSON.parse(bytesFor(contents, descriptor, "archive"));
  if (
    value.abi !== descriptor.abi ||
    value.context !== expected.context ||
    canonical(value.index) !== canonical(expected.index) ||
    canonical(value.delivery) !== canonical(expected.delivery) ||
    !Array.isArray(value.pages) ||
    !count(value.records) ||
    value.records !== descriptor.records
  )
    throw Error("reader audit does not bind this static delivery");
  let records = 0;
  for (const page of value.pages) {
    auditPageRef(page);
    if (value.abi === "airi-reader-audit/1" && page.encoding !== undefined)
      throw Error("legacy reader audit cannot contain encoded pages");
    records += page.records;
  }
  if (!Number.isSafeInteger(records) || records !== value.records)
    throw Error("reader audit record count mismatch");
  return value;
}
export function decodeAuditPage(contents, page) {
  auditPageRef(page);
  if (page.encoding !== undefined) throw Error("encoded reader audit requires authenticated decoding");
  const rows = JSON.parse(bytesFor(contents, page, "page"));
  if (!Array.isArray(rows) || rows.length !== page.records) throw Error("invalid reader audit page count");
  return rows;
}
/** Authenticate every stored object, including paged-codec children, then the
 * expanded bytes and record count. A compressed blob hash is not a plain hash. */
export async function readAuditPage(load, page) {
  page = auditPageRef(page);
  const get = async (hash) => {
    const bytes = await load(hash);
    if (!bytes || digest(bytes) !== hash) throw Error("reader audit page is missing or corrupt");
    return bytes;
  };
  if (!page.encoding) return decodeAuditPage(await get(page.hash), page);
  const bytes = await readRawQueryBytes(
    { get },
    { encoding: page.encoding, hash: page.hash, plainHash: page.plainHash, bytes: page.bytes },
  );
  if (bytes.length !== page.bytes) throw Error("reader audit expanded byte count differs");
  const rows = JSON.parse(bytes);
  if (!Array.isArray(rows) || rows.length !== page.records) throw Error("invalid reader audit page count");
  return rows;
}
