import { stat } from "node:fs/promises";
import path from "node:path";
import { bandwidthWorkers, cpuWorkers, ioConcurrency, mapPool } from "../../scripts/config/hardware.mjs";
import { deserializeError } from "../execution/diagnostics.mjs";
import { runWorkerTask } from "../execution/workers/run-worker-task.mjs";
import { outputManifestRecord } from "../output/output-manifest.mjs";
import { rebindDocument } from "./browser-page-rebind.mjs";

const worker = new URL("./browser-page-rebind-worker.mjs", import.meta.url);
const parallelPageBytes = 16 * 2 ** 20;

async function pageBytes(store, collection, id, document) {
  for (const hash of [
    document.outputs[`${collection}/${id}.html`],
    document.outputs[path.posix.join(collection, `content-shards/${document.search?.version}.bin`)],
  ]) {
    if (!hash) continue;
    const info = await stat(store.file(hash)).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (info) return info.size;
  }
  return 0;
}

export async function rebindBrowserPages(entries, options, signal) {
  const { store, collection, reader, navigation, before, after } = options;
  const serial = () =>
    mapPool(entries, Math.min(ioConcurrency(), 4), async ([id, document]) => {
      signal?.throwIfAborted();
      return [id, await rebindDocument({ ...options, id, document })];
    });
  const lanes = Math.min(bandwidthWorkers(entries.length), ioConcurrency(entries.length));
  if ((!reader && !navigation) || lanes < 2 || entries.length < 2) return serial();

  const pages = await mapPool(entries, ioConcurrency(), async ([id, document]) => {
    signal?.throwIfAborted();
    return { id, document, bytes: await pageBytes(store, collection, id, document) };
  });
  if (pages.reduce((total, page) => total + page.bytes, 0) < parallelPageBytes) return serial();
  const largest = pages.reduce((maximum, { bytes }) => Math.max(maximum, bytes), 0);
  // A lane processes one page at a time. Its live Unicode strings and
  // authenticated buffers can occupy several times the encoded page size.
  const workers = cpuWorkers({ perWorkerBytes: 128 * 2 ** 20 + 12 * largest, items: lanes });
  if (workers < 2) return serial();
  const batches = Array.from({ length: workers }, () => ({ bytes: 0, pages: [] }));
  for (const { id, document, bytes } of pages.sort((a, b) => b.bytes - a.bytes)) {
    const batch = batches.reduce((smallest, current) =>
      current.bytes < smallest.bytes ? current : smallest,
    );
    batch.bytes += Math.max(1, bytes);
    const { key, taskInput, pageTemplate, search, outputs } = document;
    batch.pages.push({
      id,
      document: {
        key,
        taskInput,
        pageTemplate: { usedAssets: pageTemplate?.usedAssets },
        search: { version: search?.version },
        outputs: outputManifestRecord(outputs),
      },
    });
  }

  signal?.throwIfAborted();
  const cancelled = new Int32Array(new SharedArrayBuffer(4));
  const stop = () => Atomics.store(cancelled, 0, 1);
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const results = await mapPool(batches, workers, async (batch) => {
      const result = await runWorkerTask(worker, {
        root: store.root,
        collection,
        reader,
        navigation,
        before,
        after,
        cancelled,
        pages: batch.pages,
      });
      if (result.error) throw deserializeError(result.error);
      return result.pages;
    });
    signal?.throwIfAborted();
    const byName = new Map(results.flat());
    return entries.map(([id]) => [id, byName.get(id)]);
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}
