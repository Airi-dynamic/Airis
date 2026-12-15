import { logicalOutputsAvailable } from "../../logical/storage/logical-output-entries.mjs";
import { gunzipSync } from "node:zlib";
import { IndexTree } from "../../../src/shared/search/index-tree.mjs";
import { logicalAddressCodec } from "../../logical/composition/logical-address-codec.mjs";
import {
  logicalAddressFile,
  logicalAddressLimitsFor,
} from "../../../src/shared/logical/logical-addresses.mjs";
import { logicalRangeRows, logicalRangeRefValid } from "../../../src/shared/logical/logical-range.mjs";
import { readStoredLogicalRange } from "../../logical/storage/logical-range-store.mjs";
import { LogicalRangeWriter } from "../../logical/storage/logical-range-writer.mjs";
import { LogicalOutputCatalog } from "../../logical/storage/logical-output-catalog.mjs";
import { publishContentBatch } from "../../content/content-publication-buffer.mjs";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";

/** Bind visibility to actual outline rows. IDs remain the author-facing
 * exclusion protocol; this closed ordinal projection only removes repeated
 * ID-to-position joins from a reader's selection transaction. */
export async function storeSourceOutlineVisibility({
  store,
  session,
  implementation,
  outline,
  selections,
  signal,
  onProgress,
  readRange = (ref) => readStoredLogicalRange(store, ref, signal),
  readIndex = async (hash) => gunzipSync(unwrapPayload(await store.getAuthenticated(hash))),
}) {
  const exclusions = Object.fromEntries(
    Object.entries(selections).map(([key, value]) => [key, value.outline ?? null]),
  );
  const compute = async () => {
    const catalog = await LogicalOutputCatalog.open(store, signal),
      pending = new Map();
    let bytes = 0;
    const emit = (payload, hash) => {
      if (!pending.has(hash)) bytes += payload.length;
      pending.set(hash, payload);
      const file = logicalAddressFile(hash);
      catalog.includeOutput(file, hash);
      return file;
    };
    const drain = async (force = false) => {
      if (!force && bytes < 1024 ** 2 && pending.size < 1024) return;
      await publishContentBatch(store, pending, signal);
      pending.clear();
      bytes = 0;
    };
    const groups = new Map();
    for (const [key, root] of Object.entries(exclusions)) {
      const identity = JSON.stringify(root);
      let group = groups.get(identity);
      if (!group) {
        group = {
          root,
          keys: [],
          writer: new LogicalRangeWriter(emit, { inlineBytes: 4096 }),
          tree: root
            ? new IndexTree({ get: readIndex }, logicalAddressLimitsFor(root), logicalAddressCodec)
            : null,
        };
        groups.set(identity, group);
      }
      group.keys.push(key);
    }
    let batch = [],
      completed = 0;
    const flush = async () => {
      const ids = batch;
      batch = [];
      for (const group of groups.values()) {
        signal?.throwIfAborted();
        const hidden = group.tree ? await group.tree.getMany(group.root, ids) : new Map();
        for (const id of ids) group.writer.append(null, Number(hidden.get(id) === undefined));
        await drain();
      }
      completed += ids.length;
      onProgress?.({ completed, total: outline.count });
    };
    try {
      for await (const { value } of logicalRangeRows(outline, readRange, { signal })) {
        batch.push(value.id);
        if (batch.length === 128) await flush();
      }
      if (batch.length) await flush();
      const values = {};
      for (const group of groups.values()) {
        const root = group.writer.finish();
        for (const key of group.keys) values[key] = { rows: outline.digest, root };
      }
      await drain(true);
      return { selections: values, outputs: await catalog.finish() };
    } finally {
      await catalog.dispose();
    }
  };
  if (!session) return compute();
  const result = await session.node(
    "source-outline-visibility",
    1,
    { outline, exclusions },
    [implementation],
    compute,
    {
      signal,
      verify: (value) =>
        logicalRangeRefValid(value?.outputs) &&
        Object.keys(exclusions).every(
          (key) =>
            value.selections?.[key]?.rows === outline.digest &&
            logicalRangeRefValid(value.selections[key].root) &&
            value.selections[key].root.count === outline.count,
        ),
      restore: async (value) => {
        return logicalOutputsAvailable(store, value.outputs, signal);
      },
    },
  );
  return result.value;
}
