import { canonical, keyOf } from "../../storage/content-identity.mjs";
import { LogicalRangeWriter } from "../../logical/storage/logical-range-writer.mjs";
import { publishContentBatch } from "../../content/content-publication-buffer.mjs";
import { readStoredLogicalRange } from "../../logical/storage/logical-range-store.mjs";
import { logicalRangeRows, logicalRangeRefValid } from "../../../src/shared/logical/logical-range.mjs";
import { logicalAddressFile } from "../../../src/shared/logical/logical-addresses.mjs";

const invalid = () =>
  Object.assign(Error("Closed contribution directory is unavailable"), {
    code: "CLOSED_CONTRIBUTION_UNAVAILABLE",
  });
const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

export const closedContributionNodeKey = (product) =>
  keyOf(
    "compiler-node/v1",
    "closed-contribution-product",
    1,
    { occurrence: product.occurrence, input: product.input, boundary: product.boundary },
    [product.implementation, product.analysisKey],
  );

/** Private contribution directories use the existing bounded range pages.
 * Completed content bodies and author identities do not depend on this
 * packaging. Old per-entry AVL objects remain readable until superseded. */
export function closedContributionDirectory(store, signal) {
  const read = async (body) => {
    signal?.throwIfAborted();
    const bytes = await store.get(body);
    if (!bytes) throw invalid();
    const value = JSON.parse(bytes);
    if (![1, 2].includes(value.version) || value.kind !== "closed-contribution-directory") throw invalid();
    return value;
  };
  const checkEntry = (entry) => {
    if (typeof entry?.occurrence !== "string" || !entry.occurrence || !hash(entry.body)) throw invalid();
    return entry;
  };
  const rows = async function* (reference) {
    if (!reference) return;
    const pending = [reference.root];
    while (pending.length) {
      const node = await read(pending.pop());
      if (node.version === 2) {
        if (!logicalRangeRefValid(node.entries) || node.entries.count !== node.count) throw invalid();
        for await (const { value } of logicalRangeRows(
          node.entries,
          (ref) => readStoredLogicalRange(store, ref, signal),
          { signal },
        ))
          yield checkEntry(value);
      } else if (node.left && node.right) pending.push(node.right, node.left);
      else yield checkEntry(node.entry);
    }
  };
  const splice = async (reference, from, remove, entries, previousEntries) => {
    const root = reference ? await read(reference.root) : null;
    if (
      !Number.isSafeInteger(from) ||
      from < 0 ||
      !Number.isSafeInteger(remove) ||
      remove < 0 ||
      from + remove > (root?.count ?? 0)
    )
      throw invalid();
    const pending = new Map(),
      writer = new LogicalRangeWriter(
        (bytes, hash) => {
          pending.set(hash, bytes);
          return logicalAddressFile(hash);
        },
        { pageBytes: 128 * 1024, fanout: 256 },
      );
    const flush = async () => {
      await publishContentBatch(store, pending, signal);
      pending.clear();
    };
    const append = async (entry) => {
      writer.append(checkEntry(entry));
      if (pending.size >= 32) await flush();
    };
    const slice = async (ref, start, end) => {
      if (start === end) return;
      const page = await readStoredLogicalRange(store, ref, signal);
      if (page.rows) {
        if (!start && end === ref.count) return writer.appendRange(ref);
        for (let at = start; at < end; at++) await append(page.rows[at].value);
      } else if (page.children) {
        let ordinal = 0;
        for (const child of page.children) {
          const left = Math.max(0, start - ordinal),
            right = Math.min(child.count, end - ordinal);
          if (left < right) await slice(child, left, right);
          ordinal += child.count;
          if (ordinal >= end) break;
        }
      } else throw invalid();
    };
    if (root?.version === 2) await slice(root.entries, 0, from);
    else if (root) {
      let ordinal = 0;
      for await (const entry of previousEntries ?? rows(reference)) {
        if (ordinal++ >= from) break;
        await append(entry);
      }
    }
    for await (const entry of entries) await append(entry);
    if (root?.version === 2) await slice(root.entries, from + remove, root.count);
    else if (root) {
      let ordinal = 0;
      for await (const entry of previousEntries ?? rows(reference))
        if (ordinal++ >= from + remove) await append(entry);
    }
    const range = writer.finish();
    await flush();
    if (!range.count) return null;
    const body = await store.put(
      canonical({
        version: 2,
        kind: "closed-contribution-directory",
        count: range.count,
        entries: range,
      }),
    );
    return { version: 2, root: body, count: range.count };
  };
  return { rows, splice };
}

/** The current directory is a typed ownership root, not a history of memo
 * heads. Consumers decide how to retain each completed product's resources. */
export async function visitClosedContributionProducts(store, reference, operation, signal) {
  if (!reference) return;
  const pending = [reference.root],
    visited = new Set();
  while (pending.length) {
    signal?.throwIfAborted();
    const body = pending.pop();
    if (visited.has(body)) continue;
    visited.add(body);
    const bytes = await store.get(body);
    if (!bytes) throw invalid();
    const node = JSON.parse(bytes);
    if (![1, 2].includes(node.version) || node.kind !== "closed-contribution-directory") throw invalid();
    if (node.version === 1 && node.left) pending.push(node.right, node.left);
    else {
      if (node.version === 2 && (!logicalRangeRefValid(node.entries) || node.entries.count !== node.count))
        throw invalid();
      const entries =
        node.version === 2
          ? logicalRangeRows(node.entries, (ref) => readStoredLogicalRange(store, ref, signal), { signal })
          : [{ value: node.entry }];
      for await (const { value: entry } of entries) {
        const bytes = await store.get(entry.body);
        if (!bytes) throw invalid();
        const product = JSON.parse(bytes);
        if (product.version !== 1 || product.occurrence !== entry.occurrence || product.input !== entry.input)
          throw invalid();
        await operation(product, entry);
      }
    }
  }
}
