import { logicalOutputsAvailable } from "../logical/storage/logical-output-entries.mjs";
import { LogicalRangeWriter, logicalTextChunks } from "../logical/storage/logical-range-writer.mjs";
import { LogicalOutputCatalog } from "../logical/storage/logical-output-catalog.mjs";
import { logicalAddressFile } from "../../src/shared/logical/logical-addresses.mjs";
import { logicalRangeRefValid } from "../../src/shared/logical/logical-range.mjs";
import { logicalSourceMemberAddress } from "../../src/shared/logical/logical-document.mjs";

/** One original source scope is a reusable native product. Its public records
 * and compact identities use the same range encoding; the small private root
 * retains at most one entry per dialect/lane, independent of block count. */
export async function prepareDslInspectionSource({ inventory, source, session, implementation, signal }) {
  const store = session.store;
  let manifest,
    built = false;
  const readManifest = async (value) => {
    const bytes = await store.get(value.manifest);
    if (!bytes) return false;
    try {
      manifest = JSON.parse(bytes);
    } catch (error) {
      if (error instanceof SyntaxError) return false;
      throw error;
    }
    return (
      manifest?.version === 1 && manifest.source === source.identity && manifest.digest === source.digest
    );
  };
  const compute = async () => {
    built = true;
    const outputs = await LogicalOutputCatalog.open(store, signal);
    try {
      manifest = await storeSourceRecords({
        inventory,
        source,
        store,
        signal,
        include: (hash) => outputs.include(hash),
      });
      return {
        manifest: await store.put(Buffer.from(JSON.stringify(manifest))),
        outputs: await outputs.finish(),
      };
    } finally {
      await outputs.dispose();
    }
  };
  const result = await session.node(
    "dsl-inspection-source",
    1,
    { source: source.identity, digest: source.digest, inventory: inventory.manifest.implementation },
    [implementation],
    compute,
    {
      signal,
      verify: (value) => /^[a-f0-9]{64}$/u.test(value?.manifest ?? "") && logicalRangeRefValid(value.outputs),
      restore: async (value) => {
        if (!(await readManifest(value))) return false;
        return logicalOutputsAvailable(store, value.outputs, signal);
      },
    },
  );
  return { manifest, outputs: result.value.outputs, built };
}

async function storeSourceRecords({ inventory, source, store, signal, include }) {
  const pending = new Map();
  let pendingBytes = 0;
  const emit = (bytes, hash) => {
    include(hash);
    if (!pending.has(hash)) {
      pending.set(hash, bytes);
      pendingBytes += bytes.length;
    }
    return logicalAddressFile(hash);
  };
  const drain = async (force = false) => {
    if (!force && pendingBytes < 1024 ** 2) return;
    while (pending.size) {
      signal?.throwIfAborted();
      const batch = [];
      for (const entry of pending) {
        batch.push(entry);
        if (batch.length === 8) break;
      }
      await Promise.all(
        batch.map(async ([hash, bytes]) => {
          if ((await store.put(bytes)) !== hash) throw Error("DSL 原文页发布摘要不一致");
          pending.delete(hash);
          pendingBytes -= bytes.length;
        }),
      );
    }
  };
  const text = async (key, field) => {
    const writer = new LogicalRangeWriter(emit, { inlineBytes: 4096 }),
      decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    for (const bytes of inventory.field(key, field, signal)) {
      for (const chunk of logicalTextChunks(decoder.decode(bytes, { stream: true })))
        writer.append(chunk, chunk.length);
      await drain();
    }
    const tail = decoder.decode();
    if (tail) writer.append(tail, tail.length);
    const root = writer.finish();
    await drain();
    return root;
  };
  const groups = [];
  let current,
    records,
    identities,
    count = 0;
  const finishGroup = () => {
    if (current) groups.push({ ...current, records: records.finish(), identities: identities.finish() });
  };
  for await (const record of inventory.records({ source: source.identity, order: "inspection", signal })) {
    const lane = Number.parseInt(record.key[0], 16);
    if (!current || current.type !== record.type || current.lane !== lane) {
      finishGroup();
      current = { type: record.type, lane };
      // These are cross-product boundaries. Keep even a small completed group
      // as a reference, so recomposition neither loads nor recompresses its
      // original text. Field literals remain inline inside this source product.
      records = new LogicalRangeWriter(emit);
      identities = new LogicalRangeWriter(emit);
    }
    const identity = {
        key: record.key,
        type: record.type,
        lane,
        source: record.source,
        address: logicalSourceMemberAddress(source.identity, record.key),
      },
      following = record.following ? JSON.parse(record.following) : null;
    identities.append(identity);
    records.append({
      ...identity,
      sha256: record.digest,
      rawBytes: record.raw_bytes,
      position: {
        from: record.start,
        to: record.end,
        line: record.line,
        column: record.column,
        endLine: record.end_line,
        endColumn: record.end_column,
      },
      raw: await text(record.key, "raw"),
      following: record.following_raw_bytes
        ? {
            raw: await text(record.key, "following-raw"),
            sha256: following.digest ?? null,
            rawBytes: record.following_raw_bytes,
            dsl: Boolean(record.following_dsl),
            position: following.position,
          }
        : null,
    });
    count++;
    await drain();
  }
  finishGroup();
  await drain(true);
  return { version: 1, source: source.identity, digest: source.digest, count, groups };
}
