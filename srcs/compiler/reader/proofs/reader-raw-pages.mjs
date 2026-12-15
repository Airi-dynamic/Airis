/** Ordered raw-record pages. Page boundaries are not semantic identities. */
import { putRawQueryBytes } from "../../storage/query/raw-query-codec.mjs";
const retained = new WeakMap();
const deferred = new WeakSet(),
  work = new WeakMap();
class DeferredRawSequence {
  constructor(parts) {
    this.length = parts.reduce((n, part) => n + part.description.records, 0);
    retained.set(this, parts);
    deferred.add(this);
    work.set(this, { decodedPages: 0, decodedRecords: 0 });
    Object.freeze(this);
  }
  toJSON() {
    throw Error("deferred reader evidence requires explicit materialization or page attachment");
  }
  async *[Symbol.asyncIterator]() {
    const { iterateOwnedRawPages } = await import("./reader-owned-raw.mjs");
    yield* iterateOwnedRawPages(retained.get(this), work.get(this));
  }
}
export const isDeferredRaw = (value) => Boolean(value && deferred.has(value));

export function deferredRawFromPages(owner, description) {
  const parts = structuredClone([{ owner, description }]);
  freeze(parts);
  return new DeferredRawSequence(parts);
}
export function joinDeferredRaw(groups) {
  const parts = [];
  for (const group of groups) {
    const known = retained.get(group);
    if (!known) throw Error("deferred raw group has no owned pages");
    parts.push(...known);
  }
  freeze(parts);
  return new DeferredRawSequence(parts);
}
export async function materializeReaderRaw(records) {
  if (Array.isArray(records)) return records;
  if (!isDeferredRaw(records)) throw Error("unrecognized deferred reader evidence");
  const rows = [];
  for await (const row of records) rows.push(row);
  if (rows.length !== records.length) throw Error("deferred reader record count changed");
  return rows;
}
function freeze(value, seen = new WeakSet()) {
  if (!value || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  for (const child of Object.values(value)) freeze(child, seen);
  Object.freeze(value);
}
/** Ephemeral optimization only: the durable evidence remains the CAS pages.
 * Freeze every referenced record before registering; a caller mutation or a
 * replacement array must never silently acquire another array's page proof. */
export function rememberRawPages(records, description, owner) {
  if (!Array.isArray(records) || description.records !== records.length)
    throw Error("raw page ownership differs");
  freeze(records);
  const descriptor = structuredClone(description);
  freeze(descriptor);
  const parts = [{ owner, description: descriptor }];
  freeze(parts);
  retained.set(records, parts);
  return records;
}
export function joinRetainedRawPages(records, groups) {
  let at = 0;
  const parts = [];
  for (const group of groups) {
    const known = retained.get(group);
    if (!known) return false;
    for (const row of group)
      if (records[at++] !== row) throw Error("raw page order differs from owned records");
    parts.push(...known);
  }
  if (at !== records.length) throw Error("raw page groups omit captured records");
  Object.freeze(records);
  freeze(parts);
  retained.set(records, parts);
  return true;
}
export const retainedRawPages = (records) => retained.get(records);
export async function packRawRecordPages(store, records) {
  if (!Array.isArray(records)) throw Error("raw records must be an array");
  const encoded = records.map((record) => {
    const text = JSON.stringify(record);
    if (text === undefined) throw Error("raw record is not JSON data");
    return text;
  });
  const pages = [];
  let rows = [],
    bytes = 2;
  async function flush() {
    if (!rows.length) return;
    const text = "[" + rows.join(",") + "]";
    pages.push({
      ref: await putRawQueryBytes(store, text),
      records: rows.length,
      bytes: Buffer.byteLength(text),
    });
    rows = [];
    bytes = 2;
  }
  for (const text of encoded) {
    const length = Buffer.byteLength(text);
    if (rows.length && (rows.length >= 128 || bytes + length + 1 > 1024 ** 2)) await flush();
    rows.push(text);
    bytes += length + 1;
  }
  await flush();
  return { records: encoded.length, pages };
}
