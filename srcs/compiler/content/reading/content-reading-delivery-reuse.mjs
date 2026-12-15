import { canonical, digest } from "../../storage/content-identity.mjs";
import { readStoredLogicalRange } from "../../logical/storage/logical-range-store.mjs";
import { logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";
import { logicalAddressFile } from "../../../src/shared/logical/logical-addresses.mjs";
import { payloadPackAddress } from "../../../src/shared/wire/payload-pack.mjs";
import { readingShellNode } from "../../../src/shared/wire/reading-unit.mjs";
import { gunzipSync } from "node:zlib";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";

export const READING_DELIVERY_STRATEGY = "selected-native-fields/light-layout/1";

/** Ready fields are derived from the immutable member hashes. Position rebinding
 * can open an old body, but must produce the same input as its unclosed source. */
export const readingDeliveryInput = (rows, reading) =>
  digest(
    canonical({
      strategy: READING_DELIVERY_STRATEGY,
      rows: rows.map(({ reading, ...row }) => {
        const { contents: _contents, ...source } = reading;
        return { ...row, reading: source };
      }),
      reading,
    }),
  );

/** Only presentation shells may ignore their unused full children directory.
 * Actual geometry stays a separate dependency and is rebound when it changes. */
export const readingContentShape = (node, shell) => {
  const { shard: _shard, children, span, shards, ...content } = node;
  return shell ? { ...content, children: children.count > 0 } : { ...content, children, span, shards };
};
export const readingGeometryShape = (node) => ({ span: node.span, shards: node.shards });
export const readingDependencyDigest = (value) => digest(canonical(value));

/** One existing physical spool owns old receipts and the finite current
 * dependency frontier. Native binding consumes it before delivery begins. */
export async function stageReadingDeliveryReuse({ store, database, previous, frames, reusable, signal }) {
  database.exec(
    "CREATE TEMP TABLE old_reading_delivery(start TEXT PRIMARY KEY,input TEXT NOT NULL,value TEXT NOT NULL,current INTEGER NOT NULL) WITHOUT ROWID; " +
      "CREATE INDEX old_reading_delivery_input ON old_reading_delivery(input)",
  );
  const byStart = database.prepare("SELECT value FROM old_reading_delivery WHERE start=?"),
    byInput = database.prepare("SELECT value FROM old_reading_delivery WHERE input=?");
  if (previous?.deliverySegments) {
    const put = database.prepare("INSERT INTO old_reading_delivery VALUES(?,?,?,?)");
    for await (const { value } of logicalRangeRows(
      previous.deliverySegments,
      (ref) => readStoredLogicalRange(store, ref, signal),
      { signal },
    )) {
      if (value.strategy !== READING_DELIVERY_STRATEGY || !value.sources?.length || !value.dependencies)
        continue;
      put.run(
        value.sources[0].source + ":" + value.sources[0].from,
        value.input,
        JSON.stringify(value),
        Number(frames.matches(value.sources)),
      );
    }
  }
  return { byStart, byInput, reusable };
}

/** Receipts describe native source slices, authority, placement and actual
 * addresses. They share the physical operation's spool and completed owner. */
export async function readingDeliveryReuse({
  store,
  staged,
  reading,
  frames,
  placement,
  refs,
  rangeAddresses,
  signal,
}) {
  const { byStart, byInput, reusable } = staged;
  const address = (hash) => {
    const resource = refs.resource(hash);
    return (
      resource &&
      (resource.pack
        ? payloadPackAddress(logicalAddressFile(resource.pack), resource)
        : logicalAddressFile(hash))
    );
  };
  return {
    address,
    byInput(input) {
      if (!reusable) return null;
      const row = byInput.get(input);
      const value = row && JSON.parse(row.value);
      return value?.strategy === READING_DELIVERY_STRATEGY ? value : null;
    },
    async match(source) {
      signal?.throwIfAborted();
      if (!reusable) return null;
      const row = byStart.get(source.source + ":" + source.slot);
      if (!row) return null;
      const prior = JSON.parse(row.value),
        miss = () => null;
      if (prior.strategy !== READING_DELIVERY_STRATEGY) return miss();
      if (!frames.matches(prior.sources)) return miss();
      if (!prior.root.inline && !(await store.has(prior.root.digest))) return miss();
      for (const hash of prior.dependencies.bodies ?? []) if (!(await store.has(hash))) return miss();
      const deps = prior.dependencies;
      if (deps.edges?.some(Array.isArray)) return miss();
      const authorities = await reading.authorities([
          ...deps.shared.map((entry) => entry.key),
          ...(deps.edges ?? []).flatMap((entry) =>
            entry.parent === null ? [entry.key] : [entry.key, entry.parent],
          ),
        ]),
        replacements = new Map(),
        edgeUpdates = new Map(),
        edgeDependencies = [];
      const demanded = new Set();
      for (const entry of deps.shared)
        if (authorities.get(entry.key)?.reference !== entry.reference) demanded.add(entry.key);
      for (const entry of deps.edges ?? [])
        if (
          authorities.get(entry.key)?.reference !== entry.reference ||
          authorities.get(entry.parent)?.reference !== entry.parentReference
        ) {
          demanded.add(entry.key);
          if (entry.parent !== null) demanded.add(entry.parent);
        }
      await reading.prepareDescriptors(demanded);
      let changed = false;
      for (const entry of deps.edges ?? []) {
        const authority = authorities.get(entry.key),
          parent = authorities.get(entry.parent);
        if (!authority || (entry.parent !== null && !parent)) return miss();
        let content = entry.content;
        if (authority.reference !== entry.reference || parent?.reference !== entry.parentReference) {
          if ((await reading.descriptor(authority)).parent !== entry.parent) return miss();
          const value = await reading.edges(entry.key, authority, parent);
          content = readingDependencyDigest(value);
          if (content !== entry.content) edgeUpdates.set(entry.key, value);
        }
        edgeDependencies.push({
          ...entry,
          reference: authority.reference,
          ...(entry.parent === null ? {} : { parentReference: parent.reference }),
          content,
        });
      }
      reading.retainEdges((deps.edges ?? []).map((entry) => entry.key));
      changed ||= edgeUpdates.size > 0;
      for (const entry of deps.shared) {
        const authority = authorities.get(entry.key);
        if (!authority) return miss();
        if (authority.reference !== entry.reference) {
          const node = await reading.descriptor(authority);
          if (readingDependencyDigest(readingContentShape(node, entry.shell)) !== entry.content)
            return miss();
          replacements.set(entry.key, node);
          changed ||= readingDependencyDigest(readingGeometryShape(node)) !== entry.geometry;
        }
      }
      const positionKeys = [
        ...deps.shared.flatMap((entry) =>
          entry.binding.flowKey ? ["flow-node:" + entry.binding.flowKey] : [],
        ),
        ...deps.shards.flatMap(([, binding]) => (binding.key ? ["shard-node:" + binding.key] : [])),
      ];
      await reading.preparePositions(positionKeys);
      await placement.restorePositions(positionKeys, reading.position);
      const members = new Map();
      for (const [hash, oldAddress] of deps.members) {
        const current = address(hash);
        if (!current) return miss();
        members.set(hash, current);
        changed ||= current !== oldAddress;
      }
      // Native recipes can survive an upstream edit while their current
      // geometry paths change. Rebind only these address hints; never force
      // unchanged source rows through native export to refresh placement.
      const ranges = await rangeAddresses(prior.sources);
      changed ||= JSON.stringify(ranges) !== JSON.stringify(deps.ranges ?? []);
      const nodes = new Map(deps.shared.map((entry) => [entry.key, entry])),
        local = new Map(deps.anchors),
        positions = new Map(),
        position = async (key) => {
          if (positions.has(key)) return positions.get(key);
          const anchor = local.get(key);
          if (anchor) {
            const from = await frames.from(anchor);
            positions.set(key, from);
            return from;
          }
          const { binding } = nodes.get(key),
            origin = binding.flowKey
              ? placement.ordinal("flow-node:" + binding.flowKey)
              : binding.anchor === null
                ? 0
                : await position(binding.anchor),
            from = origin + binding.offset;
          positions.set(key, from);
          return from;
        },
        shards = new Map();
      for (const entry of deps.shared) {
        const from = await position(entry.key);
        changed ||= from !== entry.from;
      }
      for (const [key, binding, oldOrdinal] of deps.shards) {
        const ordinal =
          "scope" in binding
            ? placement.ordinal(binding.scope) + binding.ordinal
            : placement.ordinal("shard-node:" + binding.key);
        shards.set(key, ordinal);
        changed ||= ordinal !== oldOrdinal;
      }
      let page;
      if (changed) {
        page = await readStoredLogicalRange(store, prior.root, signal);
        for (const row of page.rows)
          if (row.value.body) {
            const bytes = await store.get(row.value.body);
            if (!bytes) return miss();
            row.value = JSON.parse(gunzipSync(unwrapPayload(bytes)));
          }
        const bind = (node) => (shards.has(node.key) ? { ...node, shard: shards.get(node.key) } : node),
          readdress = (entries) => entries?.map(([hash]) => [hash, members.get(hash)]);
        for (const { value } of page.rows) {
          if (value.members) value.members = readdress(value.members);
          if (value.reading.members) value.reading.members = readdress(value.reading.members);
          for (const entry of value.reading.nodes) {
            entry.node = bind(entry.node);
            if (edgeUpdates.has(entry.node.key)) entry.edges = edgeUpdates.get(entry.node.key);
          }
        }
        for (const entry of page.reading.shared) {
          const replacement = replacements.get(entry.node.key);
          entry.node = bind(
            replacement && entry.node.kind === "reading-shell"
              ? readingShellNode(replacement)
              : (replacement ?? entry.node),
          );
          entry.from = positions.get(entry.node.key);
          if (edgeUpdates.has(entry.node.key)) entry.edges = edgeUpdates.get(entry.node.key);
          if (entry.members) entry.members = readdress(entry.members);
        }
        page.reading.members = [...members, ...ranges];
      }
      return {
        page,
        receipt: {
          ...prior,
          dependencies: {
            ...deps,
            ...(deps.edges ? { edges: edgeDependencies } : {}),
            shared: deps.shared.map((entry) => ({
              ...entry,
              reference: authorities.get(entry.key).reference,
              from: positions.get(entry.key),
              geometry: replacements.has(entry.key)
                ? readingDependencyDigest(readingGeometryShape(replacements.get(entry.key)))
                : entry.geometry,
            })),
            shards: deps.shards.map(([key, binding]) => [key, binding, shards.get(key)]),
            members: [...members],
            ranges,
          },
        },
      };
    },
  };
}
