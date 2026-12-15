/** Budget-triggered retirement of derived renderer state. Opaque node tables
 * are disposable; successful receipts and completed typed stages own the
 * exact closures and node locators that survive collection. */
import path from "node:path";
import { lstatSync, readFileSync, unlinkSync } from "node:fs";
import { readdir, rm, realpath } from "node:fs/promises";
import { retainedRendererObjects } from "./retained-renderer-objects.mjs";
import {
  prunePreparedMetadata,
  preparedMetadataContainerBytes,
} from "../article/units/prepared-unit-metadata-store.mjs";
import { pruneCataloguePlanObjects } from "../article/catalog/unit-catalogue.mjs";
import { nodeRecordPath } from "../storage/node-records.mjs";
import { atomicWrite } from "../storage/store.mjs";
import { progressEnabled, withTask } from "../../platform/task-progress.mjs";

export async function evictSharedRenderer(
  shared,
  { validateLease, dryRun = false, projectRoot, allowScoped = false, checkpoint } = {},
) {
  if (!dryRun && !(await validateLease?.())) throw Error("shared renderer eviction needs an exclusive lease");
  const metadataBefore = await preparedMetadataContainerBytes(shared);
  const retain = (onVisit) =>
    retainedRendererObjects(shared, { projectRoot, allowScoped, onVisit, checkpoint });
  const retained = progressEnabled()
    ? await withTask(
        "核验共享渲染缓存引用",
        async (progress) => {
          const proof = await retain((completed) => progress.update({ completed }));
          progress.update({ completed: proof.work.visits });
          return proof;
        },
        { unit: "个引用" },
      )
    : await retain();
  const files = [];
  const retainedLocators = new Set();
  for (const [key, result] of retained.completedNodes) {
    checkpoint?.();
    const file = nodeRecordPath(shared, key);
    retainedLocators.add(file);
    // A completed typed product owns this exact ordinary locator, including
    // when its old head lived in a disposable node pack.
    if (!dryRun) {
      const text = JSON.stringify({ version: 1, key, result });
      const info = lstatSync(file, { throwIfNoEntry: false });
      if (info && !info.isFile()) throw Error("redirected renderer node");
      if (!info || info.size !== text.length || readFileSync(file, "utf8") !== text)
        await atomicWrite(file, text);
    }
  }
  const scan = async (directory, select) => {
    const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    if (entries.length && (await realpath(directory)) !== directory)
      throw Error("redirected shared cache directory");
    for (const entry of entries) {
      checkpoint?.();
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw Error("redirected shared cache object");
      if (entry.isDirectory()) await scan(file, select);
      else if (!entry.isFile()) throw Error("unknown shared cache object");
      else if (select(file)) files.push({ file, bytes: lstatSync(file).size });
    }
  };
  await scan(path.join(shared, "blobs"), (file) => {
    const name = path.basename(file);
    if (!/^[a-f0-9]{64}$/u.test(name) || path.dirname(file) !== path.join(shared, "blobs", name.slice(0, 2)))
      throw Error("unknown shared blob layout");
    return !retained.objects.has(name);
  });
  // No live reader can retain one of these heads or be writing a pack.
  for (const name of [
    "nodes",
    "node-packs",
    "node-record-index",
    "syntax",
    "syntax-packs",
    "prepared-region-memos",
    "native-minimap-leaf-memos",
    "semantic-query-memos",
  ])
    await scan(path.join(shared, name), (file) => !retainedLocators.has(file));
  if (!dryRun) {
    if (!(await validateLease())) throw Error("shared renderer lease changed");
    // Delete heads first. A crash leaves either a miss or extra orphan bytes,
    // never a head purporting to describe a partially retired closure.
    // Baselines may still name syntax generations; these are optional derived
    // state and restore as a cache miss after retirement. Retire the locators
    // before their per-document databases, under the same exclusive lease.
    for (const name of [
      "node-packs",
      "node-record-index",
      "syntax",
      "syntax-packs",
      "prepared-region-memos",
      "native-minimap-leaf-memos",
      "semantic-query-memos",
    ]) {
      checkpoint?.();
      await rm(path.join(shared, name), { recursive: true, force: true });
    }
    for (const name of ["nodes", "blobs"])
      for (const { file } of files) {
        checkpoint?.();
        if (file.startsWith(path.join(shared, name) + path.sep)) unlinkSync(file);
      }
  }
  // Immutable metadata content is a retained closure, not a disposable memo
  // head. Never unlink its live SQLite/WAL files with the head directories.
  const metadata = await prunePreparedMetadata(shared, retained.preparedMetadata, {
    dryRun,
    checkDemand: checkpoint,
  });
  const metadataReleased = dryRun ? 0 : Math.max(0, metadataBefore - metadata.containerBytesAfter);
  const packed =
    path.basename(shared) === "shared"
      ? await pruneCataloguePlanObjects(shared, retained.unitPlanObjects, { dryRun, checkpoint })
      : { deleted: 0, bytes: 0 };
  return {
    bytes: files.reduce((total, file) => total + file.bytes, 0) + metadataReleased,
    objects: files.length,
    retainedObjects: retained.objects.size,
    referenceWork: retained.work,
    unitPlanObjectsRetired: packed.deleted,
    unitPlanLogicalBytesRetired: packed.bytes,
    changedCatalogues: packed.changedFiles,
    preparedMetadataRetired: metadata.deleted,
    preparedMetadataLogicalBytesRetired: metadata.bytes,
    preparedMetadataUnavailableShards: metadata.unavailable,
    preparedMetadataCorruptShards: metadata.corruptShards,
    preparedMetadataContainerBytesReleased: metadataReleased,
    preparedMetadataLegacyNoneShards: metadata.legacyNoneShards,
    preparedMetadataVacuumPages: metadata.vacuumPages,
    preparedMetadataCheckpointBlocked: metadata.checkpointBlocked,
    preparedMetadataReclaimStalled: metadata.reclaimStalled,
  };
}
