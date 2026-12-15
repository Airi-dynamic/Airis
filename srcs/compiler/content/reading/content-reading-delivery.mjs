import { digest } from "../../storage/content-identity.mjs";
import { LogicalRangeWriter } from "../../logical/storage/logical-range-writer.mjs";
import { publishContentBatch } from "../content-publication-buffer.mjs";
import { LOGICAL_INLINE_BYTES } from "../../../src/shared/logical/logical-range.mjs";
import { readingShellNode } from "../../../src/shared/wire/reading-unit.mjs";
import { logicalAddressFile } from "../../../src/shared/logical/logical-addresses.mjs";
import { PAYLOAD_PACK_MAX_RAW } from "../../../src/shared/wire/payload-pack.mjs";
import { gunzipSync } from "node:zlib";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { encodeLogicalAddressPayload } from "../../logical/composition/logical-address-codec.mjs";
import {
  readingDeliveryReuse,
  readingContentShape,
  readingGeometryShape,
  readingDependencyDigest,
  READING_DELIVERY_STRATEGY,
  readingDeliveryInput,
} from "./content-reading-delivery-reuse.mjs";

/** Source leaves are semantic reuse units, not network requests. Nearby rows
 * share one bounded delivery leaf, including native shells and their current
 * placement. Only a selected row's member closure is prepared by the reader. */
export async function readingDelivery({
  store,
  placement,
  reading,
  frames,
  refs,
  rangeAddresses,
  staged,
  signal,
}) {
  const reuse = await readingDeliveryReuse({
    store,
    placement,
    reading,
    frames,
    refs,
    rangeAddresses,
    staged,
    signal,
  });
  const files = {},
    pending = new Map(),
    emit = (bytes, hash) => {
      pending.set(hash, bytes);
      files[logicalAddressFile(hash)] = hash;
      return logicalAddressFile(hash);
    },
    writer = new LogicalRangeWriter(emit, { inlineBytes: LOGICAL_INLINE_BYTES }),
    receipts = new LogicalRangeWriter((bytes, hash) => {
      pending.set(hash, bytes);
      return logicalAddressFile(hash);
    });
  let rows = [],
    shared = new Map(),
    members = new Map(),
    native = new Map(),
    bytes = 0,
    sources = [],
    roles = new Map(),
    sharedSizes = new Map(),
    anchors = new Map(),
    bindings = new Map();
  const shell = ({ recipe: _recipe, ...entry }) => ({
    ...entry,
    node: readingShellNode(entry.node),
    attributes: entry.attributes ?? [],
  });
  const get = (key, recipe = false) => {
      let value = native.get(key);
      if (!value || (recipe && !value.recipe)) native.set(key, (value = placement.shared(key)));
      return value;
    },
    bind = (entry) => {
      const { shard, ...value } = entry;
      if (!shard) return value;
      const ordinal =
        "scope" in shard
          ? placement.ordinal(shard.scope) + shard.ordinal
          : placement.ordinal("shard-node:" + shard.key);
      return { ...value, node: { ...value.node, shard: ordinal } };
    };
  const project = (value, rowFrom) => {
    const unit = value.reading,
      positions = new Map(unit.nodes.map((entry) => [entry.node.key, rowFrom + entry.offset])),
      dependencies = new Map(),
      position = (key) => {
        if (positions.has(key)) return positions.get(key);
        const entry = get(key),
          origin = entry.flowKey
            ? placement.ordinal("flow-node:" + entry.flowKey)
            : entry.anchor === null
              ? 0
              : position(entry.anchor),
          from = origin + entry.offset;
        positions.set(key, from);
        return from;
      };
    for (const reference of unit.shared) {
      const {
        anchor: _anchor,
        flowKey: _flowKey,
        offset: _offset,
        ...entry
      } = get(reference.key, reference.recipe);
      dependencies.set(reference.key, { ...bind(entry), from: position(reference.key) });
    }
    return {
      value: { ...value, reading: { ...unit, nodes: unit.nodes.map(bind) } },
      dependencies,
      members: new Map(
        [
          ...(unit.members ?? []),
          ...(value.members ?? []),
          ...[...dependencies.values()].flatMap((entry) => entry.members ?? []),
        ].map(([hash]) => {
          const address = reuse.address(hash);
          if (!address) throw Error("Completed reading row no longer owns its resource");
          return [hash, address];
        }),
      ),
    };
  };
  const dependencies = async () => {
    const edgeKeys = new Set(),
      edgeEntries = new Map();
    for (const entry of [...shared.values(), ...rows.flatMap(({ reading }) => reading.nodes)]) {
      if (!entry.edges) continue;
      edgeEntries.set(entry.node.key, entry);
      edgeKeys.add(entry.node.key);
      if (entry.node.parent !== null) edgeKeys.add(entry.node.parent);
    }
    // Shared shells and native edges belong to this same demanded delivery
    // group. Resolve their union once so neither half evicts the other half
    // from the adjacent-group frontier and repeats its current-source lookup.
    const authorities = await reading.authorities(new Set([...shared.keys(), ...edgeKeys])),
      declared = [],
      descriptors = new Set();
    for (const [key, entry] of shared) {
      if (roles.get(key).shell || entry.edges) descriptors.add(key);
      if (entry.edges && entry.node.parent !== null) descriptors.add(entry.node.parent);
    }
    await reading.prepareDescriptors(descriptors);
    for (const [key, entry] of shared) {
      const role = roles.get(key),
        source = get(key),
        authority = authorities.get(key);
      if (!authority) throw Error("Completed reading shell has no source authority");
      if (role.shell) {
        // A retained row owns its content, not its ancestor's current extent.
        // Bind the public shell and its receipt to the same current descriptor;
        // pairing a new authority with an old span would certify mixed pages.
        const node = await reading.descriptor(authority);
        entry.node = {
          ...node,
          ...(node.type === "shard" ? { shard: entry.node.shard } : {}),
        };
        if (node.attributes) entry.attributes = await reading.attributes(node);
        else delete entry.attributes;
      }
      declared.push({
        key,
        reference: authority.reference,
        shell: role.shell,
        content: readingDependencyDigest(readingContentShape(entry.node, role.shell)),
        geometry: readingDependencyDigest(readingGeometryShape(entry.node)),
        from: entry.from,
        binding: {
          anchor: source.anchor,
          offset: source.offset,
          ...(source.flowKey ? { flowKey: source.flowKey } : {}),
        },
      });
    }
    // A retained shell may have acquired a different current parent above.
    // Preserve the existing descriptor-before-parent semantics, extending only
    // this group's frontier when that newly observed parent was not demanded.
    const missingParents = new Set();
    for (const entry of edgeEntries.values())
      if (entry.node.parent !== null && !authorities.has(entry.node.parent))
        missingParents.add(entry.node.parent);
    if (missingParents.size)
      for (const [key, authority] of await reading.authorities(
        new Set([...authorities.keys(), ...missingParents]),
      ))
        authorities.set(key, authority);
    for (const entry of shared.values())
      if (entry.edges)
        entry.edges = await reading.edges(
          entry.node.key,
          authorities.get(entry.node.key),
          authorities.get(entry.node.parent),
          // The completed row has already placed these shared native shells.
          // Edge capture only needs their relative position; following the
          // global anchor/page indexes again would repeat that preparation.
          { from: entry.from, parent: entry.node.parent, parentFrom: shared.get(entry.node.parent)?.from },
        );
    const edgeDependencies = [...edgeEntries].map(([key, entry]) => ({
      key,
      reference: authorities.get(key).reference,
      parent: entry.node.parent,
      ...(entry.node.parent === null
        ? {}
        : { parentReference: authorities.get(entry.node.parent).reference }),
      content: readingDependencyDigest(entry.edges),
    }));
    reading.retainEdges(edgeEntries.keys());
    return {
      edges: edgeDependencies,
      shared: declared,
      anchors: [...anchors],
      shards: [...bindings].map(([key, [binding, ordinal]]) => [key, binding, ordinal]),
      members: [...members],
    };
  };
  const leaf = async (values, closure, bodies) => {
    const delivered = [];
    for (const value of values) {
      let contents = value.reading.contents;
      if (!contents && value.reading.ordinary && value.reading.members?.length) {
        contents = [];
        for (const [hash] of value.reading.members) {
          signal?.throwIfAborted();
          const bytes = await store.get(hash);
          if (!bytes) throw Error("Completed reading content is unavailable");
          contents.push([hash, gunzipSync(unwrapPayload(bytes)).toString()]);
        }
      }
      if (contents?.length) {
        const complete = { ...value, reading: { ...value.reading, contents } },
          bytes = encodeLogicalAddressPayload(JSON.stringify(complete));
        // A normal component closes its existing finite native field set.
        // Oversized ranges retain their original independently readable fields.
        if (unwrapPayload(bytes).length <= PAYLOAD_PACK_MAX_RAW) {
          const body = digest(bytes);
          pending.set(body, bytes);
          files[logicalAddressFile(body)] = body;
          bodies.push(body);
          delivered.push({
            key: value.key,
            body,
            ordinary: value.reading.ordinary,
            ...(value.layout ? { layout: value.layout } : {}),
          });
          continue;
        }
      }
      const { contents: _contents, ...reading } = value.reading,
        native = value.reading.contents ? { ...value, reading } : value,
        raw = JSON.stringify(native);
      // Large non-ordinary/native metadata also stays behind the existing
      // selected body reference. Selection needs only its layout and kind;
      // ordinary small rows still share the same inline delivery leaf.
      if (Buffer.byteLength(raw) > 32 * 1024) {
        const bytes = encodeLogicalAddressPayload(raw),
          body = digest(bytes);
        pending.set(body, bytes);
        files[logicalAddressFile(body)] = body;
        bodies.push(body);
        delivered.push({
          key: value.key,
          body,
          ordinary: value.reading.ordinary,
          ...(value.layout ? { layout: value.layout } : {}),
        });
      } else delivered.push(native);
    }
    const writer = new LogicalRangeWriter(emit, {
      pageBytes: Infinity,
      fanout: Number.MAX_SAFE_INTEGER,
      inlineBytes: LOGICAL_INLINE_BYTES,
      beforePublish(page) {
        page.reading = closure;
      },
    });
    // The public tree is also the reader's layout projection: ordinals keep
    // their native order, while extents are source-flow spans of those units.
    for (const [index, value] of delivered.entries()) writer.append(value, values[index].reading.extent);
    return writer.finish();
  };
  const flush = async () => {
    if (!rows.length) return;
    const proof = await dependencies(),
      ranges = await rangeAddresses(sources),
      reading = {
        version: 1,
        shared: [...shared.values()].map((entry) => (roles.get(entry.node.key).shell ? shell(entry) : entry)),
        members: [...members, ...ranges],
      },
      deliveredRows = rows.map((value) => ({
        ...value,
        reading: {
          ...value.reading,
          nodes: value.reading.nodes.map((entry) => (entry.shell ? shell(entry) : entry)),
        },
      })),
      input = readingDeliveryInput(deliveredRows, reading),
      prior = reuse.byInput(input);
    let root;
    const bodies = [];
    if (
      prior &&
      (prior.root.inline || (await store.has(prior.root.digest))) &&
      (await Promise.all((prior.dependencies.bodies ?? []).map((hash) => store.has(hash)))).every(Boolean)
    ) {
      root = prior.root;
      if (!root.inline) files[logicalAddressFile(root.digest)] = root.digest;
      for (const hash of prior.dependencies.bodies ?? []) {
        files[logicalAddressFile(hash)] = hash;
        bodies.push(hash);
      }
    } else {
      // Large complete recipes use the existing external body reference.
      // Classification stays in this bounded metadata leaf; only an actual
      // mount demand opens the component's closed native fields.
      root = await leaf(deliveredRows, reading, bodies);
    }
    writer.appendRange(root);
    receipts.append({
      strategy: READING_DELIVERY_STRATEGY,
      input,
      root,
      sources,
      dependencies: { ...proof, ranges, bodies },
    });
    await publishContentBatch(store, pending, signal);
    pending.clear();
    rows = [];
    shared = new Map();
    members = new Map();
    native = new Map();
    sources = [];
    roles = new Map();
    sharedSizes = new Map();
    anchors = new Map();
    bindings = new Map();
    bytes = 0;
  };
  return {
    async retain(source) {
      const retained = await reuse.match(source);
      if (!retained) return 0;
      await flush();
      const { receipt, page } = retained;
      if (page) {
        const values = page.rows.map((row) => row.value);
        receipt.input = readingDeliveryInput(values, page.reading);
        const bodies = [];
        receipt.root = await leaf(values, page.reading, bodies);
        receipt.dependencies.bodies = bodies;
      } else if (!receipt.root.inline) files[logicalAddressFile(receipt.root.digest)] = receipt.root.digest;
      for (const hash of receipt.dependencies.bodies ?? []) files[logicalAddressFile(hash)] = hash;
      writer.appendRange(receipt.root);
      receipts.append(receipt);
      await publishContentBatch(store, pending, signal);
      pending.clear();
      return receipt.root.count;
    },
    async append(value, from, source) {
      signal?.throwIfAborted();
      const row = project(value, from),
        rowBytes = Buffer.byteLength(
          JSON.stringify({
            ...row.value,
            reading: {
              ...row.value.reading,
              nodes: row.value.reading.nodes.map((entry) => (entry.shell ? shell(entry) : entry)),
            },
          }),
        ),
        references = new Map(value.reading.shared.map((entry) => [entry.key, entry])),
        sharedSize = (key, entry) =>
          Buffer.byteLength(
            JSON.stringify(
              (roles.get(key)?.shell ?? true) && references.get(key).shell ? shell(entry) : entry,
            ),
          ),
        extra = () =>
          rowBytes +
          [...row.dependencies].reduce(
            (size, [key, entry]) => size + Math.max(0, sharedSize(key, entry) - (sharedSizes.get(key) ?? 0)),
            0,
          ) +
          [...row.members].reduce(
            (size, entry) => size + (members.has(entry[0]) ? 0 : Buffer.byteLength(JSON.stringify(entry))),
            0,
          );
      if (rows.length && bytes + extra() > PAYLOAD_PACK_MAX_RAW) await flush();
      bytes += extra();
      const currentValue = row.value;
      if (currentValue.members)
        currentValue.members = currentValue.members.map(([hash]) => [hash, row.members.get(hash)]);
      if (currentValue.reading.members)
        currentValue.reading.members = currentValue.reading.members.map(([hash]) => [
          hash,
          row.members.get(hash),
        ]);
      rows.push(currentValue);
      const last = sources.at(-1);
      if (last?.source === source.source && last.input === source.input && last.to === source.slot) last.to++;
      else
        sources.push({ source: source.source, input: source.input, from: source.slot, to: source.slot + 1 });
      for (const entry of value.reading.nodes) {
        anchors.set(entry.node.key, { source: source.source, slot: source.slot, offset: entry.offset });
        if (entry.shard)
          bindings.set(entry.node.key, [
            entry.shard,
            row.value.reading.nodes.find((item) => item.node.key === entry.node.key).node.shard,
          ]);
      }
      for (const reference of value.reading.shared) {
        const prior = roles.get(reference.key);
        roles.set(reference.key, { shell: (prior?.shell ?? true) && !!reference.shell });
        const entry = get(reference.key);
        if (entry.shard)
          bindings.set(reference.key, [entry.shard, row.dependencies.get(reference.key).node.shard]);
      }
      for (const [key, entry] of row.dependencies) {
        shared.set(key, entry);
        sharedSizes.set(key, sharedSize(key, entry));
      }
      for (const [key, address] of row.members) members.set(key, address);
      // A stable content-key boundary lets edits rejoin healthy following
      // groups. The byte cap, rather than total document size, bounds a leaf.
      if (bytes >= 128 * 1024 && (parseInt(row.value.key.slice(-2), 16) & 3) === 0) await flush();
    },
    async finish() {
      await flush();
      const root = writer.finish(),
        deliverySegments = receipts.finish();
      await publishContentBatch(store, pending, signal);
      return { root, files, deliverySegments };
    },
  };
}
