import "../../storage/store.mjs";
import { parentPort } from "node:worker_threads";
import { ContentStore } from "../../storage/storage-access.mjs";
import { readStoredSearchProjection } from "../projection/search-projection.mjs";
import { serializeError } from "../../execution/diagnostics.mjs";
import {
  prepareSearchDocument,
  transportPreparedSearchDocument,
  preparedSearchDocumentBytes,
  preparedSearchTransfers,
} from "../../../scripts/search/search-document.mjs";

let busy = false;
parentPort.on("message", async ({ ticket, cacheRoot, reference, retainedLimit }) => {
  if (busy) throw Error("overlapping search document preparation");
  busy = true;
  try {
    const store = new ContentStore(cacheRoot);
    const owned =
      typeof store.getAuthenticated === "function"
        ? { root: store.root, get: (hash) => store.getAuthenticated(hash) }
        : store;
    let projection;
    try {
      projection = await readStoredSearchProjection(owned, reference);
    } catch (error) {
      // Repair depends on the final delivered page. Speculation never reads
      // that mutable page and never starts an independent recovery writer.
      if (error.code !== "SEARCH_PROJECTION_UNAVAILABLE") throw error;
      parentPort.postMessage({ ticket, value: null, missing: true });
      return;
    }
    const began = performance.now(),
      value = transportPreparedSearchDocument(prepareSearchDocument(projection), retainedLimit);
    if (!value) {
      parentPort.postMessage({ ticket, value: null, oversized: true });
      return;
    }
    const bytes = preparedSearchDocumentBytes(value);
    if (bytes > retainedLimit) parentPort.postMessage({ ticket, value: null, oversized: true });
    else
      parentPort.postMessage(
        { ticket, value, bytes, preparationMs: performance.now() - began },
        preparedSearchTransfers(value),
      );
  } catch (error) {
    parentPort.postMessage({ ticket, error: serializeError(error) });
  } finally {
    busy = false;
  }
});
