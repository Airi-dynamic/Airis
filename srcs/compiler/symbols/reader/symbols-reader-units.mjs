/** Completed native normalization units in the existing leased, immutable CAS. */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir, realpath } from "node:fs/promises";
import { keyOf, canonical } from "../../storage/content-identity.mjs";
import { atomicWrite } from "../../storage/storage-access.mjs";
import { PackedProofStore } from "../../storage/proofs/packed-proof-store.mjs";
import { ProofMemo, ProofIntegrityError } from "../../storage/proofs/proof-memo.mjs";
import { semanticModuleClosure } from "../../semantic/evidence/semantic-module-closure.mjs";
import { acquireReader } from "../../storage/cache/storage-lifecycle.mjs";
import {
  putRawObjectComposition,
  RAW_OBJECT_ENCODING,
  validateRawObjectManifest,
} from "../../storage/query/raw-query-object.mjs";
import {
  packRawRecordPages,
  rememberRawPages,
  isDeferredRaw,
} from "../../reader/proofs/reader-raw-pages.mjs";
import { putRawQueryBytes } from "../../storage/query/raw-query-codec.mjs";
import {
  READER_UNIT_KIND,
  validReaderUnitDescriptor,
  validateReaderUnit,
  readReaderUnit,
} from "./symbols-reader-unit-proof.mjs";
import {
  freezeNormalized,
  packNormalizedSection,
  retainNormalizedSection,
  assertNormalizedEquivalent,
} from "../../reader/proofs/reader-normalized-pages.mjs";
import { nativeReaderSelectionContext, nativeReaderSelectionPatch } from "./symbols-reader-selection.mjs";
import {
  READER_PROJECTION_KIND,
  READER_PROJECTION_ASSEMBLY_KIND,
  validReaderProjectionAssembly,
  validReaderProjection,
  projectedReaderSections,
} from "../../reader/proofs/reader-projection-proof.mjs";

export async function withNativeReaderUnits(cache, run, { deferRaw = false } = {}) {
  if (!cache) return run(null);
  await mkdir(cache, { recursive: true });
  cache = await realpath(cache);
  const release = await acquireReader(cache, { purpose: "native-reader-normalized-units" }),
    directory = path.join(cache, "navigation-owned-v1");
  const store = new PackedProofStore(directory),
    memo = new ProofMemo(directory, { store });
  try {
    return await store.withLease(async () => {
      const root = fileURLToPath(new URL("../../../../", import.meta.url));
      const closure = await semanticModuleClosure(
        [
          "srcs/compiler/symbols/lsp/reader/symbols-lsp-reader.mjs",
          "srcs/compiler/symbols/reader/symbols-reader-units.mjs",
        ],
        { root, packageLocks: ["srcs/package-lock.json"] },
      );
      const verifier = keyOf("NativeReaderUnitProducer/1", process.versions.node, closure.identity);
      const options = (recipe) => ({
        kind: READER_UNIT_KIND,
        verifier,
        inputs: recipe,
        accept: (value) => validReaderUnitDescriptor(value, recipe),
      });
      const provenance = new WeakMap();
      const remember = (unit, descriptor, recipe) => {
        for (const key of ["file", "hierarchy", "boundaries", "workspaceSymbols", "metrics", "plan"])
          freezeNormalized(unit[key]);
        Object.freeze(unit);
        provenance.set(unit, { descriptor, recipe });
        return unit;
      };
      return run({
        deferred: deferRaw,
        async lookup(recipe) {
          const proof = await memo.lookup(options(recipe));
          if (!proof) return null;
          try {
            const unit = await readReaderUnit(store, proof.value, recipe, { deferRaw, owner: cache });
            if (!isDeferredRaw(unit.raw) && proof.value.unit?.encoding === RAW_OBJECT_ENCODING) {
              const manifest = validateRawObjectManifest(
                JSON.parse(await store.read("objects", proof.value.unit.hash)),
              );
              const description = manifest.arrays.find((array) => array.name === "raw");
              if (!description || manifest.arrays.length !== 1) throw Error("native unit raw pages missing");
              rememberRawPages(unit.raw, { records: description.records, pages: description.pages }, cache);
            }
            return remember(unit, proof.value, recipe);
          } catch (error) {
            throw new ProofIntegrityError("retained native reader unit is corrupt: " + error.message);
          }
        },
        async save(recipe, unit) {
          validateReaderUnit(unit, recipe, { scrub: true });
          const proof = await memo.prove({
            ...options(recipe),
            run: async () => {
              const { raw, ...base } = unit,
                adapter = { put: async (bytes) => (await store.put(bytes)).hash };
              const description = await packRawRecordPages(adapter, raw);
              const unitRef = await putRawObjectComposition(
                adapter,
                base,
                [{ name: "raw", ...description }],
                { storeBase: (bytes) => putRawQueryBytes(adapter, bytes) },
              );
              if (!deferRaw) rememberRawPages(raw, description, cache);
              return { schema: "NativeReaderUnitDescriptor/1", recipe: keyOf(recipe), unit: unitRef };
            },
          });
          const retained =
            deferRaw || proof.status === "reused"
              ? await readReaderUnit(store, proof.value, recipe, { deferRaw, owner: cache })
              : unit;
          if (proof.status === "reused")
            for (const key of ["file", "hierarchy", "boundaries", "workspaceSymbols"])
              assertNormalizedEquivalent(retained[key] ?? null, unit[key] ?? null);
          return {
            ...proof,
            unit: remember(unit, proof.value, recipe),
            ...(deferRaw ? { raw: retained.raw } : {}),
          };
        },
        async project({ units, files, hierarchy, boundaries, workspaceSymbols, selected, sourceHash }) {
          if (!units.length) return null;
          if (
            units[0].kind !== "workspace" ||
            units[0].workspaceSymbols !== workspaceSymbols ||
            units.length !== selected.length + 1 ||
            units.slice(1).some((unit, i) => unit.kind !== "file" || unit.name !== selected[i])
          )
            throw Error("native projection selection differs from completed units");
          const nativeHierarchy = {},
            nativeBoundaries = [];
          for (const unit of units) {
            if (!provenance.has(unit)) throw Error("native projection has no completed unit proof");
            if (unit.kind === "file" && files[unit.name] !== unit.file)
              throw Error("native projection file was replaced");
            for (const [id, node] of Object.entries(unit.hierarchy)) {
              if (nativeHierarchy[id] || hierarchy[id] !== node)
                throw Error("native projection hierarchy was replaced");
              nativeHierarchy[id] = node;
            }
            nativeBoundaries.push(...unit.boundaries);
          }
          if (
            Object.keys(nativeHierarchy).length !== Object.keys(hierarchy).length ||
            Object.keys(files).length !== selected.length ||
            nativeBoundaries.length !== boundaries.length ||
            nativeBoundaries.some((row, i) => row !== boundaries[i])
          )
            throw Error("native projection contains facts outside completed units");
          for (const unit of units.slice(1))
            if (sourceHash(unit.name) !== unit.file.sourceHash)
              throw Error("projection source identity changed");
          const groups = { files: [], hierarchy: [], boundaries: [], workspaceSymbols: [] },
            projectedHierarchy = {},
            projectedBoundaries = [],
            adapter = { put: async (bytes) => (await store.put(bytes)).hash };
          const work = {
            executedUnits: 0,
            reusedUnits: 0,
            executedSections: 0,
            reusedSections: 0,
            encodedRecords: 0,
            reusedRecords: 0,
            encodedBytes: 0,
          };
          const inputs = {
              selected,
              units: units.map((unit) => {
                const p = provenance.get(unit);
                return { unit: p.descriptor, recipe: p.recipe };
              }),
            },
            computed = new Map();
          const assembly = await memo.prove({
            kind: READER_PROJECTION_ASSEMBLY_KIND,
            verifier: keyOf("NativeReaderProjectionAssemblyProducer/1", verifier),
            inputs,
            accept: (value) => validReaderProjectionAssembly(value, inputs),
            run: async () => {
              const context = nativeReaderSelectionContext({ hierarchy, selected, sourceHash }),
                projections = [];
              for (const unit of units) {
                const origin = provenance.get(unit),
                  patch = nativeReaderSelectionPatch(unit, context),
                  values = projectedReaderSections(unit, patch),
                  sections = {};
                computed.set(unit, values);
                let allReused = true;
                for (const [key, value] of Object.entries(values)) {
                  // A new continuation must not re-encode the unchanged file/outline or
                  // workspace-symbol section. Each output consumes only its own patch.
                  const selectedPatch = {
                    schema: patch.schema,
                    nodes: key === "hierarchy" ? patch.nodes : [],
                    boundaries: key === "boundaries" ? patch.boundaries : [],
                  };
                  const proof = await memo.prove({
                    kind: READER_PROJECTION_KIND,
                    verifier: keyOf("NativeReaderProjectionProducer/1", verifier),
                    inputs: {
                      unit: origin.descriptor,
                      recipe: origin.recipe,
                      section: key,
                      patch: selectedPatch,
                    },
                    accept: (v) => validReaderProjection(v, unit.kind, key),
                    run: async () => ({
                      schema: "NativeReaderProjection/1",
                      sections: {
                        [key]: await packNormalizedSection(
                          adapter,
                          value,
                          key === "boundaries" ? "array" : "object",
                        ),
                      },
                    }),
                  });
                  const reused = proof.status === "reused",
                    section = proof.value.sections[key];
                  allReused &&= reused;
                  work[reused ? "reusedSections" : "executedSections"]++;
                  sections[key] = section;
                  work[reused ? "reusedRecords" : "encodedRecords"] += section.records;
                  if (!reused) work.encodedBytes += section.pages.reduce((n, p) => n + p.bytes, 0);
                }
                work[allReused ? "reusedUnits" : "executedUnits"]++;
                projections.push({ schema: "NativeReaderProjection/1", patch, sections });
              }
              return { schema: "NativeReaderProjectionAssembly/1", projections };
            },
          });
          work.assembly = assembly.status;
          for (const [i, unit] of units.entries()) {
            const projection = assembly.value.projections[i],
              values = computed.get(unit) ?? projectedReaderSections(unit, projection.patch);
            if (assembly.status === "reused") work.reusedUnits++;
            for (const [key, section] of Object.entries(projection.sections)) {
              groups[key].push({ owner: cache, description: section });
              if (assembly.status === "reused") {
                work.reusedSections++;
                work.reusedRecords += section.records;
              }
            }
            Object.assign(projectedHierarchy, values.hierarchy);
            projectedBoundaries.push(...values.boundaries);
          }
          Object.assign(hierarchy, projectedHierarchy);
          for (let i = 0; i < boundaries.length; i++) boundaries[i] = projectedBoundaries[i];
          for (const [key, value] of Object.entries({ files, hierarchy, boundaries, workspaceSymbols }))
            retainNormalizedSection(value, key === "boundaries" ? "array" : "object", groups[key]);
          return work;
        },
      });
    });
  } catch (error) {
    // The normalizer preserves diagnostic context by wrapping errors. Keep the
    // integrity gate even when its cause travelled through that wrapper.
    let integrity = error;
    while (integrity && integrity.code !== "PROOF_INTEGRITY") integrity = integrity.cause;
    if (integrity)
      await atomicWrite(
        path.join(directory, "integrity-state.json"),
        canonical({
          schema: "OwnedNavigationIntegrity/1",
          status: "failed",
          failure: { operation: "native-reader-unit", message: error.message },
          recovery: "Explicit repair and a successful exclusive scrub are required.",
        }),
      );
    throw error;
  } finally {
    try {
      await store.close();
    } finally {
      await release();
    }
  }
}
