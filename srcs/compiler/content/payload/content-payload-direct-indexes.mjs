import { gunzipSync } from "node:zlib";
import { digest } from "../../storage/content-identity.mjs";
import {
  checkLogicalRangePage,
  logicalRangeRefValid,
  readInlineLogicalRange,
} from "../../../src/shared/logical/logical-range.mjs";
import { IndexTree } from "../../index/index-tree.mjs";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import {
  logicalAddressFile,
  logicalAddressIndexValid,
  logicalAddressLimitsFor,
} from "../../../src/shared/logical/logical-addresses.mjs";

/** The bounded page manifests declare the global lookup roots. Only their
 * authenticated radix pages and external values need direct transport. The
 * layout/geometry roots also own their range metadata hierarchy: selecting a
 * reading window must not first discover these pages through another index.
 * Neither path follows row values into native nodes or component content. */
export async function contentPayloadDirectIndexes({
  html,
  refs,
  read,
  outputs,
  previousRangeRoots = [],
  signal,
}) {
  const indexes = new Map(),
    ranges = new Map(),
    collect = (value) => {
      if (!value || typeof value !== "object") return;
      if (logicalAddressIndexValid(value)) {
        indexes.set(value.root.ref, value);
        return;
      }
      for (const child of Object.values(value)) collect(child);
    };
  for (const match of html.matchAll(
    /<script\b[^>]*\bid="(airi-logical-document|airi-logical-outline|airi-rich-headings)"[^>]*>([\s\S]*?)<\/script>/gu,
  )) {
    const [, name, wire] = match;
    if (name === "airi-rich-headings" && (!wire.trim() || match[0].includes('data-shard-inline="1"')))
      continue;
    const manifest = JSON.parse(wire);
    if (name === "airi-rich-headings") {
      // The resident heading already supplies its ordinal. Its range pages
      // alone are on the startup path; the preview's ID index stays packed.
      if (manifest.version === 2 && logicalRangeRefValid(manifest.root))
        ranges.set(manifest.root.digest, manifest.root);
      continue;
    }
    collect(manifest);
    if (name === "airi-logical-document" && manifest.version === 2)
      for (const reference of [manifest.layout, manifest.geometry])
        if (logicalRangeRefValid(reference)) ranges.set(reference.digest, reference);
  }
  let resources = 0,
    bytes = 0;
  const get = async (hash) => {
    signal?.throwIfAborted();
    const resource = refs.resource(hash);
    if (!resource) throw Error("Unowned direct logical index resource: " + hash);
    const payload = await read(hash),
      encoded = unwrapPayload(payload),
      raw = gunzipSync(encoded);
    if (!resource.direct) {
      refs.direct(hash);
      refs.directBytes(hash, encoded.length);
      resources++;
      bytes += payload.length;
    }
    outputs[logicalAddressFile(hash)] = hash;
    return raw;
  };
  for (const index of indexes.values()) {
    const tree = new IndexTree({ get }, logicalAddressLimitsFor(index.root)),
      pending = [index.root];
    while (pending.length) {
      signal?.throwIfAborted();
      const descriptor = pending.pop();
      // A completed prior direct root owns this immutable subtree's complete
      // index closure. Current ownership retained its resources and verified
      // their physical bytes; only a changed path needs another inspection.
      if (refs.directIndexesComplete && refs.resource(descriptor.ref)?.direct) continue;
      const root = { ...descriptor, layout: index.root.layout },
        node = await tree.inspect(root);
      if (node.kind === "branch") pending.push(...node.children);
      else {
        const external = node.rows.filter((row) => row.inline === undefined);
        if (external.length)
          await tree.getMany(
            root,
            external.map((row) => row.key),
          );
      }
    }
  }
  const previousRanges = new Set(previousRangeRoots),
    visited = new Set();
  const visitRange = async (reference) => {
    signal?.throwIfAborted();
    if (reference.inline === undefined) {
      if (visited.has(reference.digest)) return;
      visited.add(reference.digest);
      // Only this producer marks direct resources. Radix pages and their
      // scalar/address values cannot be native logical-range pages; a restored
      // direct range page therefore owns the complete prior range subtree.
      // Fresh marks in this pass are not certificates for an unfinished walk.
      const resource = refs.resource(reference.digest);
      if (previousRanges.size && refs.directIndexesComplete && resource?.direct && resource.changed === 0)
        return;
    }
    const page =
      reference.inline === undefined
        ? checkLogicalRangePage(JSON.parse(await get(reference.digest)), reference)
        : readInlineLogicalRange(reference, digest);
    if (page.source) await visitRange(page.source);
    else if (page.children) for (const child of page.children) await visitRange(child);
    // Leaf values name native owners. They are not metadata children, and no
    // source body, DSL recipe or component member is opened by this traversal.
  };
  for (const reference of ranges.values()) {
    // This certificate belongs to the complete prior range closure, including
    // inline ancestors. An accidentally direct root page alone proves no such
    // closure; only a preceding declared root may skip the unchanged walk.
    if (refs.directIndexesComplete && previousRanges.has(reference.digest)) continue;
    await visitRange(reference);
  }
  return { roots: [...indexes.keys()], rangeRoots: [...ranges.keys()], resources, bytes };
}
