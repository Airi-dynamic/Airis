import { gunzipSync } from "node:zlib";
import { digest } from "../../storage/content-identity.mjs";
import { LogicalRangeWriter } from "./logical-range-writer.mjs";
import { logicalAddressFile } from "../../../src/shared/logical/logical-addresses.mjs";
import { readInlineLogicalRange, checkLogicalRangePage } from "../../../src/shared/logical/logical-range.mjs";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { publishContentBatch } from "../../content/content-publication-buffer.mjs";
import { ResidentCacheBudget } from "../../storage/cache/resident-cache-budget.mjs";
import { compilerResources } from "../../execution/execution-access.mjs";
import { AsyncLocalStorage } from "node:async_hooks";

// A composition repeatedly follows the same authenticated directory paths.
// Keep private decompressed bytes, never mutable parsed pages returned to a
// caller. Stores inside one admitted task share its acceleration allowance;
// opening another ContentStore does not acquire another memory reservation.
const rangeReadScopes = new AsyncLocalStorage();
const newReadScope = () => ({ stores: new WeakMap(), budget: new ResidentCacheBudget(0) });
const processReadScope = newReadScope();

/** A document's temporary range cache ends with its actual worker task. Idle
 * workers retain their explicit syntax/page state, not this unleased memo. */
export async function withStoredLogicalRangeReadScope(run) {
  const scope = newReadScope();
  try {
    return await rangeReadScopes.run(scope, run);
  } finally {
    scope.budget.resize(0);
  }
}

const rangeReadOwner = (store) => {
  const scope = rangeReadScopes.getStore() ?? processReadScope,
    allowance = Math.floor(compilerResources().memoryBytes / 32);
  if (scope.budget.maxBytes !== allowance) scope.budget.resize(allowance);
  let owner = scope.stores.get(store);
  if (!owner) {
    owner = {
      entries: new Map(),
      pending: new Map(),
      budget: scope.budget,
    };
    scope.stores.set(store, owner);
  }
  return owner;
};
const unavailable = (cause) =>
  Object.assign(Error("Stored logical range unavailable"), {
    code: "LOGICAL_RANGE_UNAVAILABLE",
    cause,
  });

/** Private compiler consumers use the same authenticated range pages as public
 * delivery. A missing derivation is a cache miss; I/O and cancellation remain
 * operation failures. */
export async function readStoredLogicalRange(store, ref, signal) {
  signal?.throwIfAborted();
  const owner = ref.inline === undefined ? rangeReadOwner(store) : null,
    known = owner?.entries.get(ref.digest);
  let raw = known?.raw;
  known?.lease.touch();
  if (owner && !raw) {
    let pending = owner.pending.get(ref.digest);
    if (!pending) {
      pending = (async () => {
        const bytes = await (store.getAuthenticated?.(ref.digest) ?? store.get(ref.digest));
        try {
          return gunzipSync(unwrapPayload(bytes));
        } catch (cause) {
          throw unavailable(cause);
        }
      })().finally(() => {
        if (owner.pending.get(ref.digest) === pending) owner.pending.delete(ref.digest);
      });
      owner.pending.set(ref.digest, pending);
    }
    raw = await pending;
  }
  signal?.throwIfAborted();
  try {
    const page = ref.inline === undefined ? JSON.parse(raw) : readInlineLogicalRange(ref, digest);
    const result = checkLogicalRangePage(page, ref);
    if (owner && !owner.entries.has(ref.digest)) {
      const lease = owner.budget.claim(raw.byteLength + 256, () => owner.entries.delete(ref.digest));
      if (lease) owner.entries.set(ref.digest, { raw, lease });
    }
    return result;
  } catch (cause) {
    throw unavailable(cause);
  }
}

/** Reuse completed subtrees without replaying their rows into a new spool. */
export async function storeLogicalRangeRoots(store, roots, signal) {
  const pending = new Map(),
    writer = new LogicalRangeWriter((bytes, hash) => {
      pending.set(hash, bytes);
      return logicalAddressFile(hash);
    });
  for await (const root of roots) {
    signal?.throwIfAborted();
    if (root) writer.appendRange(root);
    if (pending.size >= 32) {
      await publishContentBatch(store, pending, signal);
      pending.clear();
    }
  }
  const root = writer.finish();
  await publishContentBatch(store, pending, signal);
  return root;
}

export async function storeLogicalRangeEntries(
  store,
  entries,
  signal,
  { onPublish, onReference, inlineBytes = 0 } = {},
) {
  const pending = new Map();
  let bytes = 0;
  const writer = new LogicalRangeWriter(
    (value, hash) => {
      pending.set(hash, value);
      bytes += value.length;
      return logicalAddressFile(hash);
    },
    { inlineBytes, onReference },
  );
  const drain = async () => {
    await publishContentBatch(store, pending, signal);
    if (pending.size && onPublish)
      await onPublish({
        pages: pending.size,
        bytes: [...pending.values()].reduce((sum, value) => sum + value.length, 0),
      });
    pending.clear();
    bytes = 0;
  };
  for await (const entry of entries) {
    signal?.throwIfAborted();
    writer.append(entry);
    if (bytes >= 1024 ** 2) await drain();
  }
  const root = writer.finish();
  await drain();
  return root;
}
