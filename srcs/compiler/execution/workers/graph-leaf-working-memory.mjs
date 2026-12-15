import { stat } from "node:fs/promises";
import { ContentStore } from "../../storage/storage-access.mjs";

// The existing 256 MiB floor covers incremental runtime/grammar initialization
// and transient parsing/analysis. Charge the actual structured-cloned payload,
// not only html/md fields absent from ordinary region tasks.
export function leafPayloadUnits(value) {
  const pending = [value],
    seen = new Set();
  let units = 0,
    sourceResolution = false;
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === "string") {
      units += item.length;
      continue;
    }
    if (!item || typeof item !== "object" || seen.has(item)) continue;
    seen.add(item);
    if (item.deferredSymbols) sourceResolution = true;
    if (ArrayBuffer.isView(item)) {
      units += item.byteLength;
      continue;
    }
    if (item instanceof ArrayBuffer) {
      units += item.byteLength;
      continue;
    }
    if (item instanceof Map) {
      units += item.size * 16;
      for (const [key, value] of item) {
        pending.push(key);
        pending.push(value);
      }
      continue;
    }
    if (item instanceof Set) {
      units += item.size * 8;
      for (const value of item) pending.push(value);
      continue;
    }
    const values = Object.values(item);
    units += values.length * 8;
    for (const value of values) pending.push(value);
  }
  return { units, sourceResolution };
}

export function createLeafWorkingMemory() {
  const contexts = new Map();
  return async (input) => {
    const { units, sourceResolution } = leafPayloadUnits(input);
    let contextBytes = 0;
    if (input.semanticContext && input.cacheRoot) {
      const key = input.cacheRoot + ":" + input.semanticContext;
      let pending = contexts.get(key);
      if (!pending) {
        // Workload sizing only. The worker still performs the ordinary CAS
        // digest verification and semantic-context decoding on every real read.
        pending = stat(new ContentStore(input.cacheRoot).file(input.semanticContext)).then(
          (info) => info.size,
        );
        contexts.set(key, pending);
      }
      contextBytes = await pending;
    }
    const represented = Math.max(
      units,
      input.html?.length ?? input.md?.length ?? 0,
      input.block?.utf8Bytes ?? 0,
      input.block?.utf16Length ?? 0,
    );
    const memoryBytes =
      input.kind === "citations"
        ? 512 * 2 ** 20 + represented * 8
        : input.kind === "reading-render-batch"
          ? 2 * 2 ** 30
          : Math.max(256 * 2 ** 20, Math.min(2 * 2 ** 30, 256 * 2 ** 20 + (represented + contextBytes) * 8));
    const residentActivation =
      !sourceResolution &&
      [undefined, "semantic-page", "page-region", "highlight-block"].includes(input.kind);
    return { memoryBytes, residentActivation };
  };
}
