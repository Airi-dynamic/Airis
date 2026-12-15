import { gunzipSync } from "node:zlib";
import { serializeOuter } from "parse5";
import { IndexTree } from "../index/index-tree.mjs";
import { digest } from "../storage/content-identity.mjs";
import { logicalAddressLimitsFor } from "../../src/shared/logical/logical-addresses.mjs";
import { logicalRangeRows } from "../../src/shared/logical/logical-range.mjs";
import { logicalNodeAddress } from "../../src/shared/logical/logical-document.mjs";
import { readStoredLogicalRange } from "./storage/logical-range-store.mjs";
import { unwrapPayload } from "../../scripts/page/payload-script.mjs";
import { placeShardContent } from "../../src/shared/wire/shard-placement.mjs";
import { shardPlaceholderAttributes } from "../../src/shared/wire/shard-placeholder.mjs";
import { rangePositionReader } from "./storage/logical-range-positions.mjs";

/** Explicit full HTML adapter for native pixel layout and components awaiting
 * window lifecycle support. It reads the real logical tree/placement recipes;
 * it never recovers content from mounted DOM or invents a nativeWindow flag.
 * Output remains a stream; a renderer requesting one HTML string pays that cost. */
export async function* logicalDocumentHtml(store, manifest, { signal, inner = false } = {}) {
  const shardPosition =
    manifest.version === 2 && manifest.shardPositions
      ? rangePositionReader(store, manifest.shardPositions, signal)
      : null;
  const text = async (root) => {
    let value = "";
    for await (const { value: chunk } of logicalRangeRows(
      root,
      (ref) => readStoredLogicalRange(store, ref, signal),
      { signal },
    ))
      value += chunk;
    return value;
  };
  const lookup = async (index, id) => {
    const tree = new IndexTree(
      {
        get: async (hash) => {
          signal?.throwIfAborted();
          const bytes = await store.get(hash);
          if (!bytes) throw Error("Logical HTML address unavailable");
          return gunzipSync(unwrapPayload(bytes));
        },
      },
      logicalAddressLimitsFor(index.root),
    );
    return (await tree.getMany(index.root, [digest(id)])).get(digest(id));
  };
  const read = async (reference) => {
    if (typeof reference !== "string") return reference;
    const location = manifest.bodies ? await lookup(manifest.bodies, reference) : reference;
    let wire;
    if (Array.isArray(location)) {
      const [page, slot, count] = location;
      for await (const { value } of logicalRangeRows(
        { file: `content-shards/${page}.bin`, digest: page, count, extent: count },
        (ref) => readStoredLogicalRange(store, ref, signal),
        { from: slot, to: slot + 1, signal },
      ))
        wire = value;
    } else if (typeof location === "string") {
      const bytes = await store.get(location);
      if (!bytes) throw Error("Logical HTML node unavailable");
      wire = gunzipSync(unwrapPayload(bytes)).toString("utf8");
    }
    const node = JSON.parse(wire);
    if (node.version !== 1 || node.kind !== "logical-node") throw Error("Invalid logical HTML node");
    return node;
  };
  const body = async (delivery) => {
    const bytes = await store.get(delivery.body);
    if (!bytes) throw Error("Logical HTML delivery unavailable");
    return gunzipSync(unwrapPayload(bytes)).toString("utf8");
  };
  const walk = async function* (reference, parent, skip = false) {
    signal?.throwIfAborted();
    const node = await read(reference);
    if (node.type === "markup" || node.type === "literal") {
      for await (const { value } of logicalRangeRows(
        node.fragments,
        (ref) => readStoredLogicalRange(store, ref, signal),
        { signal },
      ))
        yield await text(value);
      return;
    }
    if (node.type === "slice") {
      const delivery = JSON.parse(await text(node.delivery)),
        { from, to } = node.slice;
      yield placeShardContent(
        (await body(delivery)).slice(from, to),
        delivery.placement.filter(([at]) => at >= from && at < to).map(([at, value]) => [at - from, value]),
      );
      return;
    }
    if (node.type === "text" || node.type === "comment") {
      yield serializeOuter(
        node.type === "text"
          ? { nodeName: "#text", value: await text(node.text), parentNode: parent }
          : { nodeName: "#comment", data: await text(node.text) },
      );
      return;
    }
    let closing = "",
      element = parent;
    if (node.type === "element" && !skip) {
      const attrs = node.attributes ? JSON.parse(await text(node.attributes)) : [];
      element = {
        nodeName: node.tag,
        tagName: node.tag,
        namespaceURI: node.namespace,
        attrs,
        childNodes: [],
      };
      const empty = serializeOuter(element),
        suffix = `</${node.tag}>`;
      if (empty.endsWith(suffix)) {
        closing = suffix;
        yield empty.slice(0, -suffix.length);
      } else yield empty;
    } else if (node.type === "shard") {
      const delivery = JSON.parse(await text(node.delivery)),
        ordinal = shardPosition
          ? (await shardPosition(logicalNodeAddress("node", node.key)))?.ordinal
          : manifest.shardPositions
            ? await lookup(manifest.shardPositions, logicalNodeAddress("node", node.key))
            : node.shard,
        id = "airi-shard-" + ordinal,
        aliases = [];
      for await (const { value } of logicalRangeRows(
        node.aliases,
        (ref) => readStoredLogicalRange(store, ref, signal),
        { signal },
      ))
        aliases.push(await text(value));
      const attrs = shardPlaceholderAttributes({
        ...delivery,
        id,
        owners: aliases.filter((alias) => alias !== id),
      });
      attrs.push(
        `data-shard-file="content-shards/${delivery.body}.bin"`,
        `data-shard-digest="${delivery.body}"`,
      );
      yield "<div " + attrs.join(" ") + ">";
      closing = "</div>";
      if (!node.children.count) yield placeShardContent(await body(delivery), delivery.placement);
    } else if (!["unit", "fragment"].includes(node.type) && !(node.type === "element" && skip))
      throw Error("Unsupported logical HTML node");
    for await (const { value: child } of logicalRangeRows(
      node.children,
      (ref) => readStoredLogicalRange(store, ref, signal),
      { signal },
    ))
      yield* walk(child.node, element);
    if (closing) yield closing;
  };
  yield* walk(manifest.root, null, inner);
}
