import path from "node:path";
import { mapBoundedIO } from "../../execution/resources/bounded-io.mjs";
import { logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";
import { readStoredLogicalRange } from "./logical-range-store.mjs";

import { isInlineAppOutput } from "../../../src/shared/wire/inline-app-path.mjs";
import { mediaPayload } from "../../../plugins/markdown/media-fence.mjs";

export const logicalOutputDigest = (file) =>
  typeof file === "string"
    ? (/^(?:content-shards|toc-ranges|search-seeds|reading-map|demo-assets)\/([a-f0-9]{64})\.bin$/u.exec(
        file,
      )?.[1] ?? mediaPayload.exec(file)?.[1])
    : undefined;

export const logicalOutputValid = (file, hash) =>
  typeof hash === "string" &&
  (isInlineAppOutput(file) ? /^[a-f0-9]{64}$/u.test(hash) : logicalOutputDigest(file) === hash);

// Source symbol producers publish scripts at the application root. They share
// the paged catalogue codec, but are not article payloads or .bin resources.
export const applicationOutputValid = (file, hash) =>
  typeof file === "string" &&
  /^[a-f0-9]{64}$/u.test(hash) &&
  /^symbol-assets\/[a-f0-9]{64}\.(?:js|css)$/u.test(file) &&
  path.posix.basename(file).startsWith(hash + ".");

const unavailable = () =>
  Object.assign(Error("Logical output directory unavailable"), { code: "LOGICAL_OUTPUTS_UNAVAILABLE" });

/** Read a completed resource closure without importing its disposable SQL
 * writer. Storage transaction policy is not a dependency of native admission. */
export async function* logicalOutputEntries(store, root, signal, validate = logicalOutputValid) {
  const read = async (ref) => {
    try {
      return await readStoredLogicalRange(store, ref, signal);
    } catch (cause) {
      if (cause.code !== "LOGICAL_RANGE_UNAVAILABLE") throw cause;
      throw Object.assign(unavailable(), { cause });
    }
  };
  for await (const { value } of logicalRangeRows(root, read, { signal })) {
    if (!Array.isArray(value) || value.length !== 2 || !validate(value[0], value[1])) throw unavailable();
    yield value;
  }
}

export const applicationOutputEntries = (store, root, signal) =>
  logicalOutputEntries(store, root, signal, applicationOutputValid);

/** Missing catalogue pages or bodies make a cached product unavailable.
 * Cancellation and storage errors still propagate to the invoking build. */
export async function logicalOutputsAvailable(store, root, signal) {
  const batch = [];
  const present = async () => {
    const found = await mapBoundedIO(
      batch,
      Math.min(8, store.writeConcurrency ?? 8),
      (hash) => store.has(hash),
      { signal },
    );
    batch.length = 0;
    return found.every(Boolean);
  };
  try {
    for await (const [, hash] of logicalOutputEntries(store, root, signal)) {
      batch.push(hash);
      if (batch.length === 32 && !(await present())) return false;
    }
    return present();
  } catch (error) {
    if (error.code !== "LOGICAL_OUTPUTS_UNAVAILABLE") throw error;
    return false;
  }
}
