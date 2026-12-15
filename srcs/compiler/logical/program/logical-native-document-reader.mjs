import { gunzipSync } from "node:zlib";
import { IndexTreeOperation } from "../../../src/shared/search/index-tree.mjs";
import { nativeIndexCodec } from "../../index/index-codec.mjs";
import { digest } from "../../storage/content-identity.mjs";
import { readStoredLogicalRange } from "../storage/logical-range-store.mjs";
import { ResidentCacheBudget } from "../../storage/cache/resident-cache-budget.mjs";
import { compilerResources } from "../../execution/execution-access.mjs";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import {
  logicalAddressFile,
  logicalAddressLimitsFor,
  logicalAddressValueValid,
} from "../../../src/shared/logical/logical-addresses.mjs";
import { logicalRangeRows, checkLogicalRangePage } from "../../../src/shared/logical/logical-range.mjs";
import { logicalNodeAddress } from "../../../src/shared/logical/logical-document.mjs";
import { mapBoundedIO } from "../../execution/resources/bounded-io.mjs";

/** Read the requested native facts through their authoritative directories.
 * Outline state and physical reading recipes share this bounded accessor;
 * neither lookup nor node decoding depends on reading-unit selection policy. */
export function logicalNativeDocumentReader({ store, manifest, signal }) {
  const pages = new Map(),
    pendingPages = new Map(),
    ranges = new Map(),
    pendingRanges = new Map(),
    indexes = new Map(),
    budget = new ResidentCacheBudget(Math.floor(compilerResources().memoryBytes / 32)),
    page = async (hash) => {
      signal?.throwIfAborted();
      const known = pages.get(hash);
      if (known) {
        known.lease.touch();
        return known;
      }
      let pending = pendingPages.get(hash);
      if (!pending) {
        pending = (async () => {
          const bytes = await store.get(hash);
          if (!bytes) throw Error("Completed native resource is unavailable");
          const raw = gunzipSync(unwrapPayload(bytes)),
            lease = budget.claim(raw.length + bytes.length + 256, () => pages.delete(hash)),
            value = { raw, bytes, lease };
          if (lease) pages.set(hash, value);
          return value;
        })().finally(() => pendingPages.delete(hash));
        pendingPages.set(hash, pending);
      }
      return pending;
    },
    raw = async (hash) => (await page(hash)).raw,
    read = async (ref) => {
      if (ref.inline !== undefined) return readStoredLogicalRange(store, ref, signal);
      const known = ranges.get(ref.digest);
      if (known) {
        known.lease.touch();
        return checkLogicalRangePage(known.value, ref);
      }
      let pending = pendingRanges.get(ref.digest);
      if (!pending) {
        pending = (async () => {
          const bytes = await raw(ref.digest),
            value = checkLogicalRangePage(JSON.parse(bytes), ref),
            lease = budget.claim(bytes.length * 4 + 256, () => ranges.delete(ref.digest));
          if (lease) ranges.set(ref.digest, { value, lease });
          return value;
        })().finally(() => pendingRanges.delete(ref.digest));
        pendingRanges.set(ref.digest, pending);
      }
      return checkLogicalRangePage(await pending, ref);
    };
  // IndexTree's public calls are independent operations. This reader owns a
  // completed immutable directory across those calls, including parsed pages;
  // each ordinary load still verifies the caller's exact descriptor summary.
  class NativeReadIndex extends IndexTreeOperation {
    async load(reference) {
      const known = indexes.get(reference.ref);
      if (known?.layout === this.layout) {
        known.lease.touch();
        this.nodes.set(reference.ref, Promise.resolve(known.value));
        this.summaries.set(reference.ref, known.summary);
      }
      const value = await super.load(reference);
      if (!known) {
        const bytes = await raw(reference.ref),
          lease = budget.claim(bytes.length * 4 + 512, () => indexes.delete(reference.ref));
        if (lease)
          indexes.set(reference.ref, {
            layout: this.layout,
            value,
            summary: this.summaries.get(reference.ref),
            lease,
          });
      }
      return value;
    }
  }
  const index = (reference) => ({
      getMany: (root, keys) =>
        new NativeReadIndex({ get: raw }, logicalAddressLimitsFor(reference.root), nativeIndexCodec).getMany(
          root,
          keys,
        ),
    }),
    bodies = index(manifest.bodies),
    references = index(manifest.index),
    descriptors = async (input) => {
      const requested = [...input].filter((authority) => !authority.node);
      if (!requested.length) return;
      const names = [
          ...new Set(
            requested
              .map(({ reference }) => reference)
              .filter((ref) => typeof ref === "string" && ref !== manifest.root),
          ),
        ],
        locations = names.length ? await bodies.getMany(manifest.bodies.root, names.map(digest)) : new Map(),
        groups = new Map();
      for (const authority of requested) {
        const reference = authority.reference;
        if (typeof reference !== "string") {
          authority.node = reference;
          continue;
        }
        const location = reference === manifest.root ? reference : locations.get(digest(reference));
        if (typeof location === "string") {
          const key = "node:" + location;
          if (!groups.has(key)) groups.set(key, { body: location, authorities: [] });
          groups.get(key).authorities.push(authority);
        } else if (Array.isArray(location)) {
          const [body, slot, count] = location,
            key = "range:" + body;
          if (!groups.has(key)) groups.set(key, { body, count, slots: new Map() });
          const group = groups.get(key);
          if (!group.slots.has(slot)) group.slots.set(slot, []);
          group.slots.get(slot).push(authority);
        } else throw Error("Completed native node is unavailable");
      }
      await mapBoundedIO(
        [...groups.values()],
        store.readConcurrency ?? 8,
        async (group) => {
          if (group.authorities) {
            const bytes = await raw(group.body);
            for (const authority of group.authorities) authority.node = JSON.parse(bytes);
          } else {
            const slots = [...group.slots.keys()];
            for await (const { ordinal, value } of logicalRangeRows(
              {
                file: logicalAddressFile(group.body),
                digest: group.body,
                count: group.count,
                extent: group.count,
              },
              read,
              { from: Math.min(...slots), to: Math.max(...slots) + 1, signal },
            ))
              for (const authority of group.slots.get(ordinal) ?? []) authority.node = JSON.parse(value);
          }
        },
        { signal },
      );
      for (const authority of requested)
        if (typeof authority.reference === "string" && !authority.node)
          throw Error("Completed native node is unavailable");
    },
    node = async (reference) => {
      if (typeof reference !== "string") return reference;
      const authority = { reference };
      await descriptors([authority]);
      return authority.node;
    },
    field = async (ref) => {
      let value = "";
      if (ref) for await (const row of logicalRangeRows(ref, read, { signal })) value += row.value;
      return value;
    };
  let flowAnchors;
  return {
    dispose: () => budget.resize(0),
    bytes: async (hash) => (await page(hash)).bytes,
    index,
    node,
    field,
    async resolve(addresses) {
      const requested = [...addresses],
        found = await references.getMany(manifest.index.root, requested.map(digest));
      return new Map(
        requested.flatMap((address) => {
          const reference = found.get(digest(address));
          return reference ? [[address, { reference }]] : [];
        }),
      );
    },
    async descriptor(authority) {
      await descriptors([authority]);
      return authority.node;
    },
    descriptors,
    async navigationTargets(authorities) {
      const requested = [...authorities],
        flowIndex = manifest.flowPositions?.anchors;
      await descriptors(requested.map(([, authority]) => authority));
      const targets = requested.map(([address, authority]) => [address, authority.node]);
      if (!flowIndex) return new Map();
      flowAnchors ??= index(flowIndex);
      const names = targets.map(([, target]) => digest(logicalNodeAddress("node", target.key))),
        anchors = await flowAnchors.getMany(flowIndex.root, names);
      return new Map(
        targets.map(([address, target], at) => {
          const anchor = anchors.get(names[at]);
          // The completed native writer registered each node's first flow
          // leaf under this same key. Keep that local anchor; current parent
          // placement belongs to the consuming document's ordinary range tree.
          if (!target.span || !logicalAddressValueValid("range-anchor", anchor))
            throw Error("Native outline target has no reading anchor");
          return [address, { target, anchor }];
        }),
      );
    },
    attributes: async (value) => (value.attributes ? JSON.parse(await field(value.attributes)) : []),
  };
}
