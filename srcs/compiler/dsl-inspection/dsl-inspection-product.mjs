import path from "node:path";
import { fileURLToPath } from "node:url";
import { InputSnapshot } from "../storage/dependencies/inputs.mjs";
import { semanticSnapshotClosure, closureKey } from "../storage/dependencies/algorithm-keys.mjs";
import { phasePackageKey } from "../storage/dependencies/phase-package-key.mjs";
import { logicalOutputEntries } from "../logical/storage/logical-output-entries.mjs";
import { logicalRangeRefValid } from "../../src/shared/logical/logical-range.mjs";
import { mapBoundedIO } from "../execution/resources/bounded-io.mjs";
import { storeDslInspectionCatalogueProduct } from "./dsl-inspection-catalogue-producer.mjs";

/** A normal compiler product. Its native memo holds only a manifest address
 * and a paged output closure. In particular, canonical memo serialization must
 * not reorder the manifest's inline page objects and invalidate their hashes. */
export async function prepareDslInspectionProduct({ root, inventory, session, signal, onProgress }) {
  const snapshot = new InputSnapshot(),
    lock = await snapshot.hash(path.join(root, "srcs/package-lock.json")),
    reader = fileURLToPath(new URL("./inventory/dsl-source-inventory-records.mjs", import.meta.url)),
    fingerprint = async (entry, version) => {
      const closure = await semanticSnapshotClosure(root, snapshot, [entry, reader]);
      return closureKey(
        root,
        closure,
        version,
        await phasePackageKey(root, snapshot, closure, lock),
        process.version,
      );
    },
    [implementation, sourceImplementation] = await Promise.all([
      fingerprint(
        fileURLToPath(new URL("./dsl-inspection-catalogue-producer.mjs", import.meta.url)),
        "dsl-inspection-product/1",
      ),
      fingerprint(
        fileURLToPath(new URL("./dsl-inspection-source.mjs", import.meta.url)),
        "dsl-inspection-source/1",
      ),
    ]),
    store = session.store;
  let manifest,
    built = false;
  const work = { sourcesBuilt: 0, sourcesReused: 0, records: 0 };
  const restoreManifest = async (product) => {
    const bytes = await store.get(product.manifest);
    if (!bytes) return false;
    try {
      manifest = JSON.parse(bytes);
    } catch (error) {
      if (error instanceof SyntaxError) return false;
      throw error;
    }
    return (
      manifest?.version === 1 &&
      manifest.inputs === inventory.manifest.inputs &&
      manifest.inventory === inventory.manifest.implementation &&
      logicalRangeRefValid(manifest.root)
    );
  };
  const compute = async () => {
    built = true;
    const result = await storeDslInspectionCatalogueProduct({
      inventory,
      store,
      signal,
      onProgress,
      session,
      sourceImplementation,
      onWork: (value) => Object.assign(work, value),
    });
    manifest = result.manifest;
    return result.product;
  };
  const product = await session.node(
    "dsl-inspection-product",
    1,
    { inputs: inventory.manifest.inputs, inventory: inventory.manifest.implementation },
    [implementation],
    compute,
    {
      signal,
      verify: (value) => /^[a-f0-9]{64}$/u.test(value?.manifest ?? "") && logicalRangeRefValid(value.outputs),
      restore: async (value) => {
        if (!(await restoreManifest(value))) return false;
        const batch = [];
        let completed = 0;
        const present = async () => {
          const found = await mapBoundedIO(
            batch,
            Math.min(8, store.writeConcurrency ?? 8),
            (hash) => store.has(hash),
            { signal },
          );
          completed += batch.length;
          batch.length = 0;
          onProgress?.({ phase: "reuse", completed, total: value.outputs.count });
          return found.every(Boolean);
        };
        try {
          for await (const [, hash] of logicalOutputEntries(store, value.outputs, signal)) {
            batch.push(hash);
            if (batch.length === 32 && !(await present())) return false;
          }
          return present();
        } catch (error) {
          if (error.code === "LOGICAL_OUTPUTS_UNAVAILABLE") return false;
          throw error;
        }
      },
    },
  );
  return { manifest, product: product.value, implementation, sourceImplementation, built, work };
}
