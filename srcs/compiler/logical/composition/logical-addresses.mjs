import { gunzipSync } from "node:zlib";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { ContentPublicationBuffer } from "../../content/content-publication-buffer.mjs";
import { SortedIndexTreeWriter } from "../../storage/trees/sorted-index-tree.mjs";
import { digest } from "../../storage/content-identity.mjs";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { encodeLogicalAddressPayload, logicalAddressCodec } from "./logical-address-codec.mjs";
import { logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";
import {
  LOGICAL_ADDRESS_WRITE_LIMITS,
  LOGICAL_ADDRESS_POSITION_LIMITS,
  LOGICAL_ADDRESS_ENCODING,
  logicalAddressFile,
  logicalAddressValueValid,
} from "../../../src/shared/logical/logical-addresses.mjs";

/** Only the completed radix closure enters public delivery. A disposable disk
 * spool preserves first-occurrence semantics and orders fixed batches, so a
 * cold build does not revisit almost every radix branch for each random batch.
 * IndexTree still owns the canonical wire, authentication and mutation rules. */
export class LogicalAddressWriter {
  constructor({
    store,
    emit,
    signal,
    onWork,
    kind = "ordinal",
    limits = kind === "range-page" ? LOGICAL_ADDRESS_POSITION_LIMITS : LOGICAL_ADDRESS_WRITE_LIMITS,
    batchEntries = 64,
  }) {
    let batch = new Map(),
      records = 0,
      pages = 0,
      bytes = 0;
    let staging,
      closed = false;
    const stage = () =>
      (staging ??= (async () => {
        const directory = await mkdtemp(path.join(store.root, "logical-addresses-"));
        let database;
        try {
          signal?.throwIfAborted();
          database = new DatabaseSync(path.join(directory, "addresses.sqlite"));
          // This file is a derivation spool, never a published or recoverable
          // authority. A crash discards it and rebuilds from frozen inputs.
          database.exec(
            "PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-4096; CREATE TABLE entries(key TEXT PRIMARY KEY,value TEXT NOT NULL,priority INTEGER NOT NULL) WITHOUT ROWID; BEGIN",
          );
          return {
            directory,
            database,
            insert: database.prepare(
              "INSERT INTO entries(key,value,priority) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,priority=excluded.priority WHERE excluded.priority<entries.priority",
            ),
          };
        } catch (error) {
          database?.close();
          await rm(directory, { recursive: true, force: true });
          throw error;
        }
      })());
    const flush = async () => {
      if (!batch.size) return;
      const { insert } = await stage();
      signal?.throwIfAborted();
      // One disposable spool owns this entire derivation. A bounded JS batch
      // is not a durability boundary; committing each batch rewrites SQLite
      // pages repeatedly while no other reader can consume them.
      for (const [key, entry] of batch) insert.run(key, JSON.stringify(entry.value), entry.priority);
      batch.clear();
    };
    const publication = new ContentPublicationBuffer(store, {
      signal,
      onPublished(entries, receipts) {
        for (const { hash, bytes: length } of receipts) {
          const file = emit(entries.get(hash), hash);
          if (file !== logicalAddressFile(hash)) throw Error("Logical address publication path differs");
          pages++;
          bytes += length;
        }
      },
    });
    const tree = new SortedIndexTreeWriter(
      { put: (text) => publication.append(encodeLogicalAddressPayload(text), true) },
      limits,
      { signal, codec: logicalAddressCodec },
    );
    this.append = async (id, location, priority = records) => {
      signal?.throwIfAborted();
      if (closed) throw Error("Logical address writer already closed");
      if (typeof id !== "string" || !logicalAddressValueValid(kind, location))
        throw Error("Invalid logical address location");
      const key = digest(id);
      if (!batch.has(key) || priority < batch.get(key).priority)
        batch.set(key, { value: location, priority });
      records++;
      if (batch.size >= batchEntries) await flush();
    };
    this.dispose = async () => {
      closed = true;
      batch.clear();
      if (!staging) return;
      const pending = staging;
      staging = undefined;
      const value = await pending;
      try {
        value.database.close();
      } finally {
        await rm(value.directory, { recursive: true, force: true });
      }
    };
    this.finish = async () => {
      if (closed) throw Error("Logical address writer already closed");
      closed = true;
      try {
        let entries;
        if (staging) {
          await flush();
          const { database } = await staging;
          entries = function* () {
            for (const row of database.prepare("SELECT key,value FROM entries ORDER BY key").iterate())
              yield [row.key, JSON.parse(row.value)];
          };
        } else {
          if (!batch.size) return null;
          // Most closed components fit the existing bounded write frontier.
          // They need the same sorted index, not a temporary database merely
          // to sort fewer than one batch of already owned rows.
          const rows = [...batch].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
          entries = function* () {
            for (const [key, entry] of rows) yield [key, entry.value];
          };
        }
        const { root } = await tree.write(entries());
        await publication.flush();
        if (!root) return null;
        onWork?.({ logicalAddressRecords: records, logicalAddressPages: pages, logicalAddressBytes: bytes });
        return { encoding: LOGICAL_ADDRESS_ENCODING, kind, root };
      } finally {
        await this.dispose();
      }
    };
  }
}

export async function storeLogicalAddresses({ entries, ...options }) {
  const writer = new LogicalAddressWriter(options);
  try {
    for await (const [id, location] of entries) await writer.append(id, location);
    return await writer.finish();
  } finally {
    await writer.dispose();
  }
}

/** Reuse the already produced range pages; do not reparse heading HTML or
 * retain another array of every title to construct its address directory. */
export async function storeRichHeadingAddresses({ html, payloads, store, signal, onWork }) {
  const match = /<script\b(?=[^>]*\bid="airi-rich-headings")[^>]*>([^<]*)<\/script>/u.exec(html);
  if (!match || !match[1].trim()) return html;
  const manifest = JSON.parse(match[1]);
  if (manifest.version !== 2 || manifest.index) return html;
  const rows = logicalRangeRows(
    manifest.root,
    async (ref) => {
      const payload =
        payloads.get(ref.file) ?? (await (store.getAuthenticated?.(ref.digest) ?? store.get(ref.digest)));
      if (!Buffer.isBuffer(payload)) throw Error("Missing logical heading page");
      return JSON.parse(gunzipSync(unwrapPayload(payload)));
    },
    { signal },
  );
  async function* entries() {
    for await (const row of rows) yield [row.value[0], row.ordinal];
  }
  const index = await storeLogicalAddresses({
    store,
    entries: entries(),
    signal,
    onWork,
    emit: (payload, hash) => {
      const file = logicalAddressFile(hash);
      payloads.set(file, payload);
      return file;
    },
  });
  const at = match.index + match[0].indexOf(">") + 1;
  return (
    html.slice(0, at) +
    JSON.stringify({ ...manifest, index }).replaceAll("<", "\\u003c") +
    html.slice(at + match[1].length)
  );
}
