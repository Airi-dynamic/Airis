import { logicalRangeRefValid } from "../logical/logical-range.mjs";

const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const interval = (value) =>
  Number.isSafeInteger(value?.from) && Number.isSafeInteger(value?.to) && value.to >= value.from;
const shard = (value) =>
  value === undefined ||
  (hash(value?.scope) && Number.isSafeInteger(value.ordinal) && value.ordinal >= 0) ||
  hash(value?.key);
const attributes = (value) =>
  value === undefined ||
  (Array.isArray(value) &&
    value.every((attribute) => typeof attribute?.name === "string" && typeof attribute.value === "string"));
const members = (value) =>
  value === undefined ||
  (Array.isArray(value) &&
    value.every((entry) => Array.isArray(entry) && hash(entry[0]) && typeof entry[1] === "string"));

/** A presented ancestor is not a complete source node. Its sparse children
 * come from the selected reading entries, never from a discovery directory. */
export function readingShellNode(node) {
  const { version, key, parent, type, tag, namespace, span, marker, shard, component, children } = node;
  return {
    version,
    kind: "reading-shell",
    key,
    parent,
    type,
    children: { count: children.count },
    ...(tag === undefined ? {} : { tag }),
    ...(namespace === undefined ? {} : { namespace }),
    ...(span === undefined ? {} : { span }),
    ...(marker === undefined ? {} : { marker }),
    ...(shard === undefined ? {} : { shard }),
    ...(component === undefined ? {} : { component }),
  };
}

const readingNodeValid = (node) =>
  hash(node?.key) &&
  (node.kind === "logical-node" ||
    (node.kind === "reading-shell" &&
      ["element", "fragment", "shard"].includes(node.type) &&
      Number.isSafeInteger(node.children?.count) &&
      node.children.count >= 0 &&
      node.attributes === undefined &&
      node.aliases === undefined));

/** Shared shells and controls carry parent-relative placement. Shards retain
 * a scope-local ordinal or an explicit range-position name, never a global
 * ordinal in stable row bytes. Every selected row lists the full anchor closure. */
export function readingSharedValid(value) {
  return (
    hash(value?.node?.key) &&
    value.node.kind === "logical-node" &&
    (value.anchor === null || hash(value.anchor)) &&
    (value.flowKey === undefined || hash(value.flowKey)) &&
    Number.isSafeInteger(value.offset) &&
    (value.recipe === undefined || logicalRangeRefValid(value.recipe)) &&
    attributes(value.attributes) &&
    shard(value.shard) &&
    members(value.members)
  );
}

/** A physical reading leaf carries its complete, already placed native shell
 * closure. These coordinates belong to delivery, never to source identity. */
export function readingLeafSharedValid(value) {
  return (
    readingNodeValid(value?.node) &&
    (value.node.kind !== "reading-shell" ||
      (value.recipe === undefined && Array.isArray(value.attributes))) &&
    Number.isSafeInteger(value.from) &&
    (value.recipe === undefined || logicalRangeRefValid(value.recipe)) &&
    attributes(value.attributes) &&
    members(value.members)
  );
}

export function readingLeafValid(value) {
  return (
    value?.version === 1 &&
    Array.isArray(value.shared) &&
    value.shared.every(readingLeafSharedValid) &&
    members(value.members)
  );
}

/** A placed row owns a sparse native tree: ancestor shells, its complete
 * formatting/component nodes and the actual surrounding reader controls.
 * Coordinates are relative to that row; they are placement, not source identity.
 * Recipes and descriptors are the existing native products, not another DSL. */
export function readingUnitValid(value) {
  return (
    (value?.version === 1 || value?.version === 2) &&
    typeof value.ordinary === "boolean" &&
    Number.isSafeInteger(value.extent) &&
    value.extent > 0 &&
    Array.isArray(value.nodes) &&
    value.nodes.length > 0 &&
    value.nodes.every(
      (entry) =>
        readingNodeValid(entry?.node) &&
        (entry.node.kind !== "reading-shell" || (entry.shell === true && Array.isArray(entry.attributes))) &&
        Number.isSafeInteger(entry.offset) &&
        shard(entry.shard) &&
        (entry.shell === undefined || entry.shell === true) &&
        (entry.recipe === undefined || logicalRangeRefValid(entry.recipe)) &&
        attributes(entry.attributes),
    ) &&
    Array.isArray(value.ranges) &&
    value.ranges.every(interval) &&
    Array.isArray(value.shells) &&
    value.shells.every((entry) => hash(entry?.key) && interval(entry)) &&
    members(value.members) &&
    members(value.contents) &&
    (value.version === 1 ||
      (Array.isArray(value.shared) &&
        value.shared.every(
          (entry) =>
            hash(entry?.key) &&
            (entry.shell === undefined || entry.shell === true) &&
            (entry.recipe === undefined || entry.recipe === true) &&
            (entry.reserve === undefined || entry.reserve === true),
        )))
  );
}
