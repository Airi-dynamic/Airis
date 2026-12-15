/** Build-only original protocol evidence. These CAS pages are retained by the
 * prebuild receipt, never by the published navigation/resource closure. */
import { canonical } from "../../storage/content-identity.mjs";
import { hash } from "../symbols-contract.mjs";
import { validateRef } from "../../navigation/navigation-protocol.mjs";

import { isDeferredRaw } from "../../reader/proofs/reader-raw-pages.mjs";
import { importRetainedRawPages } from "../../reader/proofs/reader-owned-raw.mjs";

export const READER_AUDIT_ABI = "airi-reader-audit/1";
export const ENCODED_READER_AUDIT_ABI = "airi-reader-audit/2";

export async function packReaderAudit(store, { index, delivery, features, onWork }) {
  validateRef(index);
  validateRef(delivery);
  hash(features.context);
  hash(features.toolDigest);
  if (!Array.isArray(features.raw) && !isDeferredRaw(features.raw))
    throw Error("reader audit requires original protocol records");
  const retained = await importRetainedRawPages(store, features.raw);
  const pages =
    retained?.pages.map((page) => ({
      ...(typeof page.ref === "string" ? { hash: page.ref } : page.ref),
      bytes: page.bytes,
      records: page.records,
    })) ?? [];
  const abi = retained ? ENCODED_READER_AUDIT_ABI : READER_AUDIT_ABI;
  const work = {
    encodedPages: 0,
    encodedRecords: 0,
    reusedPages: pages.length,
    reusedRecords: retained?.records ?? 0,
  };
  let rows = [],
    bytes = 2;
  const flush = async () => {
    if (!rows.length) return;
    const text = `[${rows.join(",")}]`;
    pages.push({ hash: await store.put(text), bytes: Buffer.byteLength(text), records: rows.length });
    work.encodedPages++;
    work.encodedRecords += rows.length;
    rows = [];
    bytes = 2;
  };
  if (!retained)
    for await (const record of features.raw) {
      const text = canonical(record),
        size = Buffer.byteLength(text);
      if (rows.length && (rows.length >= 128 || bytes + size + 1 > 1024 ** 2)) await flush();
      rows.push(text);
      bytes += size + 1;
    }
  await flush();
  const value = {
    abi,
    adapter: features.abi,
    context: features.context,
    toolDigest: features.toolDigest,
    index,
    delivery,
    records: features.raw.length,
    pages,
  };
  const text = canonical(value);
  await onWork?.({ ...work });
  return {
    abi,
    context: value.context,
    delivery,
    hash: await store.put(text),
    bytes: Buffer.byteLength(text),
    records: value.records,
  };
}
