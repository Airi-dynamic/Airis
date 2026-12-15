import { mergeLogicalAddressIndexes } from "./logical-address-composition.mjs";
import { writeLogicalDocumentTree } from "../logical-document-tree.mjs";
import { storeLogicalRangeRoots } from "../storage/logical-range-store.mjs";
import { logicalNativeNodePolicy } from "../program/logical-native-policy.mjs";

/** Only the current tree can admit a graft's completed resource closure. The
 * parent composes those roots with its own directory, without replaying every
 * immutable child output through the structural writer's SQLite catalogue. */
export async function writeLogicalDocumentComposition(options) {
  const roots = [],
    indexOutputs = {},
    composeIndexes = options.composeGraftIndexes ?? composeLogicalGraftIndexes,
    product = await writeLogicalDocumentTree({
      ...options,
      nodePolicy: options.nodePolicy ?? logicalNativeNodePolicy,
      composeGraftIndexes: (input) =>
        composeIndexes({ ...input, onOutputs: (name, value) => (indexOutputs[name] = value) }),
      onGraft: async (graft, placement) => {
        roots.push(graft.outputs);
        await options.onGraft?.(graft, placement);
      },
    });
  if (product.composition && Object.keys(indexOutputs).length)
    product.composition.indexOutputs = indexOutputs;
  const ownedIndexes = Object.values(indexOutputs).flatMap((value) => (value ? [value.outputs] : []));
  if (roots.length || ownedIndexes.length)
    product.outputs = await storeLogicalRangeRoots(
      options.store,
      [...roots, product.outputs, ...ownedIndexes],
      options.signal,
    );
  return product;
}

/** Grafted content owns its original index pages. The small structural writer
 * replaces only its own directories and changed contribution roots; immutable
 * sibling indexes are never replayed as business rows. */
export async function composeLogicalGraftIndexes({
  store,
  signal,
  catalog,
  base,
  grafts,
  previous,
  onOutputs,
}) {
  const old = new Map((previous?.grafts ?? []).map((row) => [row.key, row.manifest]));
  const next = new Map(grafts.map((row) => [row.key, row.manifest]));
  const keys = new Set([...old.keys(), ...next.keys()]);
  const merge = (name, kind, prior, select, ownBefore, ownAfter) =>
    mergeLogicalAddressIndexes({
      store,
      signal,
      catalog,
      kind,
      previous: prior ?? null,
      previousOutputs: previous?.indexOutputs?.[name],
      onOutputs: onOutputs && ((value) => onOutputs(name, value)),
      changes: [
        ...(prior
          ? [...keys].map((key) => ({ before: select(old.get(key)), after: select(next.get(key)) }))
          : grafts.map((row) => ({ before: null, after: select(row.manifest) }))),
        // The structural root owns each borrowed root's current parent path.
        // Its page placements must be applied after source-local root pages.
        { before: prior ? ownBefore : null, after: ownAfter },
      ],
    });
  const positions = async (field) => ({
    version: 1,
    root: base[field].root,
    anchors: await merge(
      field + ".anchors",
      "range-anchor",
      previous?.manifest[field]?.anchors,
      (value) => value?.[field]?.anchors ?? null,
      previous?.base[field]?.anchors ?? null,
      base[field].anchors,
    ),
    pages: await merge(
      field + ".pages",
      "range-page",
      previous?.manifest[field]?.pages,
      (value) => value?.[field]?.pages ?? null,
      previous?.base[field]?.pages ?? null,
      base[field].pages,
    ),
  });
  return {
    index: await merge(
      "index",
      "reference",
      previous?.manifest.index,
      (value) => value?.index ?? null,
      previous?.base.index ?? null,
      base.index,
    ),
    bodies: await merge(
      "bodies",
      "node",
      previous?.manifest.bodies,
      (value) => value?.bodies ?? null,
      previous?.base.bodies ?? null,
      base.bodies,
    ),
    flowPositions: await positions("flowPositions"),
    shardPositions: await positions("shardPositions"),
  };
}
