import { blockPaletteEntries } from "./semantic-block-palette.mjs";
import { publishSemanticObjects } from "../../symbols/semantic-object-publication.mjs";
import { ContentStore, CompilerSession } from "../../storage/storage-access.mjs";
import { writePreparedMetadata } from "../../article/units/prepared-unit-metadata.mjs";
import { readSemanticBlock, consumeFreshSemanticBlock } from "./semantic-block-ir.mjs";
import { produceSemanticBlockAnalysis } from "./semantic-block-analysis.mjs";
import { UnitDeliveryReader } from "../../article/units/unit-delivery-reader.mjs";
import {
  readPreparedWebUnit,
  readPreparedWebStructure,
  PREPARED_WEB_UNIT_ENCODING,
} from "../../article/regions/prepared-web-unit.mjs";
import { codeTokenClass } from "../../../render/code/code-palette.mjs";
import { recordSemanticObject } from "../../storage/storage-observation.mjs";

/** Delivery/search facts can remain available while the optional full shard
 * analysis was retired. A logical exporter actually needs that analysis: use
 * the ordinary frozen-body producer to restore it, then authenticate the same
 * requested reference. Never substitute a different generation's geometry. */
export async function readSemanticBlockStructure(store, block, reference, { signal } = {}) {
  try {
    return await readPreparedWebStructure(store, reference, { signal });
  } catch (error) {
    if (
      error.code !== "PREPARED_WEB_UNIT_INVALID" ||
      error.stage !== "read" ||
      !block ||
      !/^[a-f0-9]{64}$/u.test(reference.analysisKey ?? "")
    )
      throw error;
    signal?.throwIfAborted();
    await prepareSemanticBlock({
      block,
      palette: (block.palette ?? []).map((rule) => [rule, codeTokenClass(rule)]),
      analysisKey: reference.analysisKey,
      metadataEncoding: reference.metadataEncoding ?? "v8",
      cacheRoot: store.root,
      force: true,
      signal,
    });
    return readPreparedWebStructure(store, reference, { signal });
  }
}

export async function prepareSemanticBlock(task) {
  task = {
    metadataEncoding: "json",
    ...task,
    palette: blockPaletteEntries(task.block, task.palette),
  };
  if (!/^[a-f0-9]{64}$/u.test(task.analysisKey ?? "")) return computeStoredSemanticBlock(task);
  const session = new CompilerSession(task.cacheRoot, {
    force: task.force,
    privateMemo: "prepared-semantic-region",
  });
  let built = false;
  const result = await session.node(
    "prepared-semantic-region",
    2,
    {
      body: task.block.body,
      utf8Bytes: task.block.utf8Bytes,
      utf16Length: task.block.utf16Length,
      palette: task.palette,
    },
    [task.analysisKey, process.versions.v8, PREPARED_WEB_UNIT_ENCODING, task.metadataEncoding],
    async () => {
      built = true;
      const compute = () => computeStoredSemanticBlock(task);
      return task.inlineExecution ? task.inlineExecution.compute(compute) : compute();
    },
    {
      signal: task.signal,
      verify: (value) => value && typeof value.body === "string" && typeof value.analysis === "string",
      restore: async (value) => {
        const restore = async () => {
          try {
            if (value.delivery)
              await new UnitDeliveryReader(session.store, { maxBytes: 0 }).read(value, { purpose: "search" });
            else await readPreparedWebUnit(session.store, value);
            return true;
          } catch (error) {
            if (error.code === "PREPARED_WEB_UNIT_INVALID") return false;
            throw error;
          }
        };
        const bytes =
          Number.isSafeInteger(value.analysisBytes) && Number.isSafeInteger(value.factsBytes)
            ? 4 * (value.analysisBytes + value.factsBytes)
            : Infinity;
        return task.inlineExecution ? task.inlineExecution.restore(bytes, restore) : restore();
      },
    },
  );
  return { ...result.value, analysisKey: task.analysisKey, cacheReused: Number(!built) };
}

async function computeStoredSemanticBlock(task) {
  const store = new ContentStore(task.cacheRoot);
  const fresh = consumeFreshSemanticBlock(task.freshBlock, store, task.block);
  const raw = fresh?.html ?? (await readSemanticBlock(store, task.block));
  const { reference, objects, loose } = await produceSemanticBlockAnalysis(raw, task.palette, task.ordinal, {
    publishedBody: fresh?.body,
    metadataEncoding: task.metadataEncoding,
  });
  // A same-body fresh publication is already in loose CAS under this owner.
  // It is deliberately absent from objects; packed metadata still receives
  // every analysis/facts/presentation/delivery object and its original hash.
  const reusedBody = Boolean(fresh && reference.body === fresh.body && !objects.has(fresh.body));
  const publicObjects = new Map(
    [...loose].filter((hash) => !reusedBody || hash !== fresh.body).map((hash) => [hash, objects.get(hash)]),
  );
  await publishSemanticObjects(store, publicObjects, {
    admittedWorkerBytes: task.admittedWorkerBytes,
    signal: task.signal,
  });
  await writePreparedMetadata(store, reference, objects, { signal: task.signal });
  if (fresh) {
    // put(existingBody) records an output publication even when no physical
    // write is needed. Preserve its semantic ownership without reopening it.
    if (reusedBody) recordSemanticObject(store.root, fresh.body, true);
    task.onWork?.({
      freshRawHandoffs: 1,
      freshRawReadsAvoided: 1,
      freshRawReadBytesAvoided: task.block.utf8Bytes,
      freshRawPutsAvoided: Number(reusedBody),
      freshRawPutBytesAvoided: reusedBody ? task.block.utf8Bytes : 0,
    });
  }
  return reference;
}
