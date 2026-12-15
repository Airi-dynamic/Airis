/** Delta execution over verified unit inputs. A generation is immutable;
 * its mutable head is only a cache hint, never evidence of unchanged inputs. */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { canonical, keyOf } from "../../storage/content-identity.mjs";
import { atomicWrite } from "../../storage/store.mjs";
import { semanticModuleClosure } from "../../semantic/evidence/semantic-module-closure.mjs";
import {
  withNavigationInputStore,
  withNavigationInput,
  writeKeyedNavigationInput,
} from "../../navigation/inputs/navigation-input-capture.mjs";
import { keyedTree } from "../../navigation/inputs/navigation-keyed-input-codec.mjs";
import {
  nativeSections,
  groupNativeFacts,
  mergeNativeKey,
  nativeFileSummary,
} from "./native-merge-policy.mjs";

const kind = "owned-native-merge-generation";
const clean = (input) => ({
  schema: input.schema,
  root: structuredClone(input.root),
  proof: input.proof,
  verifier: input.verifier,
});
const accepted = (identity) => (value) =>
  value?.schema === "IndexGeneration/1" &&
  value.identity === identity &&
  value.normalizedInput?.schema === "NavigationInputCapture/2" &&
  Array.isArray(value.units);
async function generationVerifier() {
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  const closure = await semanticModuleClosure(
    ["srcs/compiler/symbols/acceptance/native-merge-generation.mjs"],
    {
      root,
      packageLocks: ["srcs/package-lock.json"],
    },
  );
  return keyOf("NativeMergeGeneration/1", closure.identity);
}
export async function mergeNativeInputs({ cache, family, inputs }, consume) {
  const seen = new Map(),
    named = new Set(),
    units = inputs.map(({ backend, input, unitKey }) => {
      const capture = clean(input);
      if (unitKey !== undefined) {
        if (typeof unitKey !== "string" || !unitKey || named.has(unitKey))
          throw Error("invalid/duplicate native unit key");
        named.add(unitKey);
        // Logical scheduling slots are not semantic identities. Every generation
        // still authenticates the exact capture, and replacement reruns its merge.
        return { id: keyOf("NativeUnitSlot/1", backend, unitKey), backend, input: capture };
      }
      const base = keyOf(backend, capture),
        ordinal = seen.get(base) ?? 0;
      seen.set(base, ordinal + 1);
      return { id: keyOf(base, ordinal), backend, input: capture };
    });
  return withNavigationInputStore(cache, async (memo) => {
    // Authenticate every current descriptor. This reads manifests, not facts.
    for (const unit of units) await withNavigationInput(cache, unit.input, () => {});
    const verifier = await generationVerifier(),
      identity = keyOf("NativeMergeInputs/1", units),
      recipe = { kind, verifier, inputs: { identity }, accept: accepted(identity) };
    const head = path.join(cache, "native-merge-heads", keyOf(family) + ".json"),
      tree = keyedTree(memo.store);
    const work = {
      unitInputsLoaded: 0,
      inputPagesRead: 0,
      inputBytesRead: 0,
      changedKeys: 0,
      comparedUnitKeys: 0,
      unchangedUnits: 0,
      treeValuesRead: 0,
      treeValuesProduced: 0,
    };
    const addStats = () => {
      work.treeValuesRead += tree.stats.valuesRead;
      work.treeValuesProduced += tree.stats.valuesProduced;
    };
    const proof = await memo.prove({
      ...recipe,
      run: async () => {
        let base = null,
          reason = "no-valid-baseline";
        try {
          const pointer = JSON.parse(await readFile(head, "utf8"));
          if (pointer.verifier === verifier) {
            const previous = await memo.lookup({
              kind,
              verifier,
              inputs: { identity: pointer.identity },
              accept: accepted(pointer.identity),
            });
            if (previous && previous.key === pointer.proof) {
              base = previous.value;
              reason = "verified-baseline";
            }
          } else reason = "merge-policy-changed";
        } catch (error) {
          if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
        }
        const currentIds = units.map((unit) => unit.id),
          beforeIds = base?.units.map((unit) => unit.id) ?? [];
        const existing = new Map(base?.units.map((unit) => [unit.id, unit]) ?? []),
          currentSet = new Set(currentIds),
          beforeSet = new Set(beforeIds);
        const sameOrder =
          canonical(currentIds.filter((id) => beforeSet.has(id))) ===
          canonical(beforeIds.filter((id) => currentSet.has(id)));
        if (!sameOrder) {
          base = null;
          existing.clear();
          reason = "unit-precedence-changed";
        }
        const unchanged = new Set(
          units
            .filter(
              (unit) =>
                existing.has(unit.id) && canonical(existing.get(unit.id).input) === canonical(unit.input),
            )
            .map((unit) => unit.id),
        );
        const removed = (base?.units ?? []).filter((unit) => !unchanged.has(unit.id)),
          added = units.filter((unit) => !unchanged.has(unit.id));
        const retained = units.filter((unit) => unchanged.has(unit.id));
        work.unchangedUnits = retained.length;
        const unitValues = new Map(retained.map((unit) => [unit.id, existing.get(unit.id)]));
        for (const unit of added) {
          const grouped = await withNavigationInput(cache, unit.input, async (input) => {
            const facts = await input.load();
            work.unitInputsLoaded++;
            work.inputPagesRead += input.work.inputPagesRead;
            work.inputBytesRead += input.work.inputBytesRead;
            return groupNativeFacts(facts);
          });
          const sections = {};
          for (const section of nativeSections) {
            const applied = await tree.apply(null, [...grouped[section]]);
            addStats();
            sections[section] = applied.root;
          }
          unitValues.set(unit.id, { ...unit, sections });
        }
        const sections = {},
          contributions = {},
          delta = {
            schema: "IndexDelta/1",
            baseline: base?.identity ?? null,
            reason,
            addedUnits: added.map((unit) => unit.id),
            removedUnits: removed.map((unit) => unit.id),
            reusedUnits: retained.map((unit) => unit.id),
            sections: {},
          };
        let fileScopes = base?.fileScopes ?? null,
          scopedFiles = base?.scopedFiles ?? 0;
        for (const section of nativeSections) {
          const affected = new Set(),
            nextRows = new Map(),
            previousRows = new Map();
          for (const unit of removed) {
            previousRows.set(unit.id, new Map(await tree.entries(unit.sections[section])));
            addStats();
          }
          for (const unit of added.map((unit) => unitValues.get(unit.id))) {
            const before = previousRows.get(unit.id) ?? new Map(),
              entries = await tree.entries(unit.sections[section]);
            addStats();
            for (const [key, value] of entries) {
              work.comparedUnitKeys++;
              if (!before.has(key) || canonical(before.get(key)) !== canonical(value)) affected.add(key);
              before.delete(key);
              // A sibling may change this key while this replaced unit's row did not.
              // Retain every replacement contribution when rebuilding that key.
              const members = nextRows.get(key) ?? [];
              members.push({ id: unit.id, backend: unit.backend, ...value });
              nextRows.set(key, members);
            }
            for (const key of before.keys()) affected.add(key);
            previousRows.delete(unit.id);
          }
          for (const rows of previousRows.values()) for (const key of rows.keys()) affected.add(key);
          const keys = [...affected],
            oldMembers = await tree.getMany(base?.contributions[section] ?? null, keys);
          addStats();
          const oldValues = await tree.getMany(base?.sections[section].root ?? null, keys);
          addStats();
          const removedIds = new Set(removed.map((unit) => unit.id)),
            memberEdits = [],
            valueEdits = [],
            scopeEdits = [];
          let records = base?.sections[section].records ?? 0;
          for (const key of keys) {
            const members = [
              ...(oldMembers.get(key) ?? []).filter((member) => !removedIds.has(member.id)),
              ...(nextRows.get(key) ?? []),
            ];
            const value = mergeNativeKey(section, members, currentIds),
              prior = oldValues.get(key);
            memberEdits.push(members.length ? [key, members] : [key]);
            valueEdits.push(value ? [key, value] : [key]);
            records += (value?.rows.length ?? 0) - (prior?.rows.length ?? 0);
            if (section === "files") {
              const summary = nativeFileSummary(value),
                previous = nativeFileSummary(prior);
              scopedFiles += Number(summary?.scoped ?? false) - Number(previous?.scoped ?? false);
              scopeEdits.push(summary ? [key, summary] : [key]);
            }
          }
          const owners = await tree.apply(base?.contributions[section] ?? null, memberEdits);
          addStats();
          const values = await tree.apply(base?.sections[section].root ?? null, valueEdits);
          addStats();
          contributions[section] = owners.root;
          sections[section] = { root: values.root, records };
          if (section === "files") {
            fileScopes = (await tree.apply(fileScopes, scopeEdits)).root;
            addStats();
          }
          work.changedKeys += keys.length;
          delta.sections[section] = {
            affectedKeys: keys.length,
            outputChanged: values.root?.ref !== base?.sections[section].root?.ref,
          };
        }
        const normalizedInput = await writeKeyedNavigationInput(memo, sections, {
          fileCount: sections.files.records,
          scoped: scopedFiles > 0,
          hoverState: sections.hovers.records ? "array" : "absent",
          order: currentIds,
        });
        return {
          schema: "IndexGeneration/1",
          identity,
          units: units.map((unit) => unitValues.get(unit.id)),
          sections,
          contributions,
          fileScopes,
          scopedFiles,
          normalizedInput,
          delta,
        };
      },
    });
    await atomicWrite(head, canonical({ identity, proof: proof.key, verifier }));
    const generation = proof.value;
    const delta =
      proof.status === "reused"
        ? {
            schema: "IndexDelta/1",
            baseline: identity,
            reason: "completed-generation-reused",
            addedUnits: [],
            removedUnits: [],
            reusedUnits: units.map((unit) => unit.id),
            sections: Object.fromEntries(
              nativeSections.map((section) => [section, { affectedKeys: 0, outputChanged: false }]),
            ),
          }
        : generation.delta;
    return consume({
      ...generation,
      delta,
      work: { ...work, status: proof.status },
      fileSummaries: async (names) => tree.getMany(generation.fileScopes, names),
      counts: {
        sourceFiles: generation.sections.files.records,
        symbols: generation.sections.symbols.records,
        occurrences: generation.sections.occurrences.records,
        guides: generation.sections.guides.records,
      },
    });
  });
}
