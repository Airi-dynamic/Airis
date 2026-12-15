import { parentPort, workerData } from "node:worker_threads";
import { serializeError } from "../execution/diagnostics.mjs";
import { ContentStore } from "../storage/store.mjs";
import { rebindDocument } from "./browser-page-rebind.mjs";

const { root, cancelled, pages, ...options } = workerData;
const store = new ContentStore(root);
const stylesheets = new Map();
try {
  const results = [];
  for (const { id, document } of pages) {
    // Drain the active CAS write before the build releases its ownership lease.
    if (Atomics.load(cancelled, 0)) break;
    results.push([id, await rebindDocument({ ...options, store, stylesheets, id, document })]);
  }
  parentPort.postMessage({ pages: results });
} catch (error) {
  parentPort.postMessage({ error: serializeError(error) });
}
