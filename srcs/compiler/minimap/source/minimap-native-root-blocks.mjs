import { keyOf } from "../../storage/content-identity.mjs";
import { sameMinimapDescription, bindMinimapDescription } from "../description/minimap-description.mjs";
import { bindMinimapShards } from "../../../src/shared/minimap/minimap-placement.mjs";
import { minimapResourcesPresent } from "../delivery/minimap-resource-membership.mjs";

const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const rowFields = new Set([
  "content",
  "fontDependencies",
  "boundaryDependencies",
  "digest",
  "paint",
  "file",
  "height",
  "box",
  "shards",
  "components",
  "origin",
  "headings",
  "subflows",
  "paintBytes",
]);

/** Transport waves do not define cache boundaries. A local content minimum
 * rejoins unchanged roots after an insertion; ordinals and bindings never
 * choose an anchor. Min/max sizes bound host IR, not browser scene admission. */
export async function* planNativeRootBlocks(batches) {
  let group = [],
    window = [];
  for await (const batch of batches)
    for (const pending of batch) {
      const score = parseInt(pending.row.input.key.slice(0, 12), 16);
      const anchor = window.length === 16 && score <= Math.min(...window);
      if (group.length >= 64 || (group.length >= 8 && anchor)) {
        yield group;
        group = [];
      }
      group.push(pending);
      window.push(score);
      if (window.length > 16) window.shift();
    }
  if (group.length) yield group;
}

function authority(group, states, { profile, environment, cacheInputs, proofCacheInputs }) {
  const facts = {
    version: 1,
    attributes: [...new Set(states.flatMap((state) => state.metadata.css.attributes))].sort(),
  };
  return {
    inputs: group.map((pending, index) => {
      const metadata = states[index].metadata,
        bound = metadata.slots === null;
      return {
        kind: bound ? "bound" : "canonical",
        key: bound ? pending.row.input.bound : pending.row.input.key,
        description: metadata,
        ...(bound ? { placement: states[index].placement ?? null } : {}),
      };
    }),
    input: cacheInputs.fromFacts(facts, profile, environment),
    proofInput: proofCacheInputs.fromFacts(facts, profile, environment),
  };
}
function validBlock(value, expected, dependencies) {
  return Boolean(
    value?.version === 1 &&
    Object.keys(value).sort().join(",") === "authority,dependencies,entries,references,version" &&
    keyOf(value.authority) === keyOf(expected) &&
    keyOf(value.dependencies) === keyOf(dependencies) &&
    Array.isArray(value.entries) &&
    value.entries.length === expected.inputs.length &&
    value.entries.every(
      (row, index) =>
        row &&
        Object.keys(row).every((name) => rowFields.has(name)) &&
        row.content === expected.inputs[index].description.content &&
        hash(row.digest) &&
        hash(row.paint) &&
        row.file === "reading-map/" + row.digest + ".bin" &&
        Number.isFinite(row.height) &&
        row.height >= 0,
    ) &&
    Array.isArray(value.references) &&
    value.references.every(hash) &&
    keyOf(value.references) === keyOf([...new Set(value.entries.map((row) => row.digest))].sort()),
  );
}

/** Only a previously produced block can skip the leaf graph. On a block miss,
 * compileRoot authenticates every actual descriptor, even when its leaf hits.
 * Hint disagreement retries under the corrected full input identity. */
export async function restoreOrCompileNativeRootBlock({
  group,
  session,
  context,
  dependencies,
  compileRoot,
  dispatcher,
  signal,
}) {
  const states = [],
    compiled = new Array(group.length),
    changed = {};
  let computed = 0,
    reused = 0,
    blockReused = false;
  // Descriptions are still discovered in the original bounded waves. Releasing
  // the browser map here is safe: cold leaf compilation explicitly sends its
  // immutable projected resource instead of trusting a resident descriptor.
  for (let from = 0; from < group.length; from += 32) {
    signal?.throwIfAborted();
    const settled = await Promise.allSettled(group.slice(from, from + 32).map((pending) => pending.load()));
    await dispatcher.release();
    const failed = settled.find((row) => row.status === "rejected");
    if (failed) throw failed.reason;
    states.push(...settled.map((row) => row.value));
  }
  for (;;) {
    signal?.throwIfAborted();
    const input = authority(group, states, context);
    try {
      const result = await session.node(
        "minimap-native-root-block",
        1,
        input,
        dependencies,
        async () => {
          let corrected = false;
          for (let from = 0; from < group.length; from += 32) {
            const end = Math.min(group.length, from + 32),
              cohort = dispatcher.cohort(end - from);
            const settled = await Promise.allSettled(
              group.slice(from, end).map(async (pending, offset) => {
                const index = from + offset;
                try {
                  let value = compiled[index];
                  if (!value) {
                    value = await compileRoot(pending, states[index], cohort);
                    compiled[index] = value;
                    computed += Number(value.computed);
                    reused += Number(value.reused);
                  }
                  if (
                    !sameMinimapDescription(states[index].metadata, value.metadata) ||
                    (value.metadata.slots === null &&
                      keyOf(states[index].placement ?? null) !== keyOf(value.state.placement ?? null))
                  )
                    corrected = true;
                  states[index] = value.state;
                  return value.unboundRow;
                } finally {
                  cohort.complete();
                }
              }),
            );
            await dispatcher.release();
            const failed = settled.find((row) => row.status === "rejected");
            if (failed) throw failed.reason;
          }
          // No memo is published for a mapping inferred from a stale hint.
          if (corrected) throw changed;
          const entries = compiled.map((row) => row.unboundRow);
          return {
            version: 1,
            authority: input,
            dependencies,
            entries,
            references: [...new Set(entries.map((row) => row.digest))].sort(),
          };
        },
        {
          signal,
          verify: (value) => validBlock(value, input, dependencies),
          restore: (value) => minimapResourcesPresent(session.store, value.references, signal),
          onCache: (row) => {
            if (row.status === "reused") blockReused = true;
          },
        },
      );
      const restored = blockReused && !compiled.some(Boolean);
      return {
        digest: result.digest,
        entries: result.value.entries,
        metadata: states.map((state) => state.metadata),
        placements: states.map((state) => state.placement),
        computed,
        proofTreesRetained: compiled.reduce((sum, row) => sum + (row?.proofTreesRetained ?? 0), 0),
        proofTreesReused: compiled.reduce((sum, row) => sum + (row?.proofTreesReused ?? 0), 0),
        reused: restored ? group.length : reused,
        blockReused: restored,
      };
    } catch (error) {
      if (error !== changed) throw error;
    }
  }
}

/** Only current placement and occurrence state reconnect the immutable IR to
 * this page. Author IDs and actual heading dependencies are never rewritten. */
export function bindCompiledRoot(entry, pending, metadata, boundPlacement) {
  const binding = bindMinimapDescription(metadata, pending.row.input);
  if (!binding.valid) throw Error("Current native root bindings differ from its compiled block");
  const { i, id } = pending.row,
    placement = metadata.slots === null ? boundPlacement : binding.placement;
  return {
    i,
    id,
    ...entry,
    shards: bindMinimapShards(entry.shards, placement),
    ...(placement ? { placement } : {}),
  };
}
