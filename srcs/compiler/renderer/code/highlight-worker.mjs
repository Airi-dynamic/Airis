import { serializeError } from "../../execution/diagnostics.mjs";
/** Dedicated bounded worker for independent code-block highlighting. */
import { parentPort } from "node:worker_threads";
import { highlightCodeBlock } from "./highlight-kernel.mjs";
let busy = false;
parentPort.on("message", async ({ id, node }) => {
  if (busy || !Number.isSafeInteger(id) || !node || node.type !== "element" || node.tagName !== "pre")
    throw Error("invalid highlight task");
  busy = true;
  try {
    const result = await highlightCodeBlock(node);
    parentPort.postMessage({ id, value: result });
  } catch (error) {
    parentPort.postMessage({ id, error: serializeError(error) });
  } finally {
    busy = false;
  }
});
