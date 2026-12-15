import { ContentStore } from "../../storage/storage-access.mjs";
import { readPreparedWebUnit } from "../../article/regions/prepared-web-unit.mjs";
import { prepareSemanticBlock } from "../blocks/semantic-block-preparation.mjs";

/** Authenticate one prepared unit and repair only its original semantic body.
 * Article callers supply their worker scheduler; native source lowering is
 * already admitted and uses the same producer inline. Neither path needs the
 * unrelated Markdown/namespace renderer merely to read a completed unit. */
export async function readSemanticPageUnit(
  block,
  reference,
  {
    cacheRoot,
    store = new ContentStore(cacheRoot),
    unitReader,
    signal,
    palette,
    getPalette,
    analysisKey,
    deliveryReader,
    purpose = "page",
    trustedPayloads,
    repair = true,
    repairReference = prepareSemanticBlock,
  },
) {
  if (analysisKey && reference?.analysisKey !== analysisKey) {
    reference = await prepareSemanticBlock({
      block,
      palette: getPalette ? getPalette() : palette,
      analysisKey,
      cacheRoot: cacheRoot ?? store.root,
    });
  }
  const owned = (value, options = {}) =>
    unitReader ? unitReader.borrow(value, options) : readPreparedWebUnit(store, value, options);
  const read = async (value, retained = trustedPayloads) => {
    const unit = deliveryReader
      ? await deliveryReader.read(value, { signal, purpose, trustedPayloads: retained })
      : null;
    return unit
      ? {
          ...unit,
          materialize: (options) => owned(value, options),
          work: {
            readMs: 0,
            decodeMs: 0,
            analysisBytes: 0,
            bytesRead: unit.work.unitDeliveryReadBytes,
            projectionCopies: 0,
            ...unit.work,
          },
        }
      : owned(value, { signal });
  };
  try {
    return await read(reference);
  } catch (error) {
    if (!repair || error.code !== "PREPARED_WEB_UNIT_INVALID" || error.stage !== "read") throw error;
    signal?.throwIfAborted();
    const repaired = await repairReference({
      kind: "semantic-page",
      ordinal: 0,
      block,
      signal,
      cacheRoot: cacheRoot ?? store.root,
      palette: getPalette ? getPalette() : palette,
      analysisKey,
      force: true,
    });
    return read(repaired, null);
  }
}
