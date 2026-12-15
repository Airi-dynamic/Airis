/** Selection-dependent links between independently witnessed native entries.
 * Never merges native answers or passes an archived handle into a live issuer. */
import { keyOf } from "../../storage/content-identity.mjs";
const selectionReasons = new Set([
  "native-target-awaits-own-file-capture",
  "frozen-target-outside-selected-reader-scope",
  "ambiguous-own-file-native-witness",
  "own-file-native-witness-not-collected",
]);

export function nativeReaderSelectionContext({ hierarchy, selected, sourceHash }) {
  const included = new Set(selected),
    own = new Map();
  const witness = (item) => {
    if (!item.semanticWitness) return null;
    const hash = sourceHash(item.file);
    if (typeof hash !== "string" || !/^[a-f0-9]{64}$/u.test(hash))
      throw Error("native continuation source is not frozen");
    return keyOf(item.family, item.file, hash, item.kind, item.selection, item.semanticWitness.symbolID);
  };
  for (const item of Object.values(hierarchy)) {
    if (item.file === item.queryOrigin && included.has(item.file) && item.semanticWitness) {
      const key = witness(item),
        ids = own.get(key) ?? [];
      ids.push(item.id);
      own.set(key, ids);
    }
  }
  return { included, own, witness };
}
/** Recompute positive AND negative lookups against this selected inventory.
 * Only resulting changes enter a projection recipe; equal output stops churn. */
export function nativeReaderSelectionPatch({ hierarchy, boundaries }, context) {
  const { included, own, witness } = context,
    foreign = new Map(),
    nodes = [],
    boundaryChanges = [];
  for (const item of Object.values(hierarchy))
    if (item.file !== item.queryOrigin) {
      const reason = included.has(item.file)
        ? "native-target-awaits-own-file-capture"
        : "frozen-target-outside-selected-reader-scope";
      foreign.set(item.id, reason);
      const ids = included.has(item.file) ? (own.get(witness(item)) ?? []) : [],
        continuation =
          included.has(item.file) && ids.length === 1
            ? { policy: "own-file-native-witness/1", id: ids[0], queryOrigin: item.file }
            : null;
      const patch = { id: item.id, reasons: {} };
      if (continuation) {
        if (keyOf(continuation) !== keyOf(item.continuation ?? null)) patch.continuation = continuation;
      } else if (Object.hasOwn(item, "continuation")) patch.removeContinuation = true;
      const actual =
        included.has(item.file) && ids.length !== 1
          ? ids.length
            ? "ambiguous-own-file-native-witness"
            : "own-file-native-witness-not-collected"
          : reason;
      for (const direction of ["incoming", "outgoing"])
        if (
          item[direction]?.status === "not-covered" &&
          selectionReasons.has(item[direction].reason) &&
          item[direction].reason !== actual
        )
          patch.reasons[direction] = actual;
      if (Object.keys(patch.reasons).length || patch.continuation || patch.removeContinuation)
        nodes.push(patch);
    }
  for (const [at, boundary] of boundaries.entries())
    if (
      foreign.has(boundary.from) &&
      selectionReasons.has(boundary.reason) &&
      boundary.reason !== foreign.get(boundary.from)
    )
      boundaryChanges.push([at, foreign.get(boundary.from)]);
  return { schema: "NativeReaderSelectionPatch/1", nodes, boundaries: boundaryChanges };
}
export function applyNativeReaderSelectionPatch({ hierarchy, boundaries }, patch) {
  if (
    patch?.schema !== "NativeReaderSelectionPatch/1" ||
    !Array.isArray(patch.nodes) ||
    !Array.isArray(patch.boundaries)
  )
    throw Error("invalid native selection patch");
  const result = { hierarchy: { ...hierarchy }, boundaries: [...boundaries] },
    seen = new Set();
  for (const row of patch.nodes) {
    const original = hierarchy[row.id];
    if (
      !original ||
      original.file === original.queryOrigin ||
      seen.has(row.id) ||
      !row.reasons ||
      Object.keys(row).some((key) => !["id", "reasons", "continuation", "removeContinuation"].includes(key))
    )
      throw Error("invalid selection node patch");
    seen.add(row.id);
    const node = { ...original };
    for (const [direction, reason] of Object.entries(row.reasons)) {
      if (
        !["incoming", "outgoing"].includes(direction) ||
        !selectionReasons.has(reason) ||
        original[direction]?.status !== "not-covered" ||
        !selectionReasons.has(original[direction].reason)
      )
        throw Error("selection patch tried to replace a service answer");
      node[direction] = { ...original[direction], reason };
    }
    if (row.removeContinuation) {
      if (row.removeContinuation !== true || row.continuation) throw Error("invalid continuation removal");
      delete node.continuation;
    }
    if (row.continuation) {
      if (
        row.continuation.policy !== "own-file-native-witness/1" ||
        typeof row.continuation.id !== "string" ||
        row.continuation.queryOrigin !== original.file ||
        Object.keys(row.continuation).sort().join() !== "id,policy,queryOrigin"
      )
        throw Error("invalid continuation patch");
      node.continuation = { ...row.continuation };
    }
    result.hierarchy[row.id] = node;
  }
  const indexes = new Set();
  for (const row of patch.boundaries) {
    if (
      !Array.isArray(row) ||
      row.length !== 2 ||
      !Number.isSafeInteger(row[0]) ||
      row[0] < 0 ||
      indexes.has(row[0]) ||
      !boundaries[row[0]] ||
      !selectionReasons.has(boundaries[row[0]].reason) ||
      !selectionReasons.has(row[1])
    )
      throw Error("invalid selection boundary patch");
    indexes.add(row[0]);
    result.boundaries[row[0]] = { ...boundaries[row[0]], reason: row[1] };
  }
  return result;
}
export function assembleNativeReaderSelection(input) {
  const patch = nativeReaderSelectionPatch(input, nativeReaderSelectionContext(input)),
    result = applyNativeReaderSelectionPatch(input, patch);
  Object.assign(input.hierarchy, result.hierarchy);
  for (let at = 0; at < result.boundaries.length; at++) input.boundaries[at] = result.boundaries[at];
}
