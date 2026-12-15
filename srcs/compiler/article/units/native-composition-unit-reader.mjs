import { nativeUnitDelivery, nativePageUnitDelivery } from "./unit-delivery-reader.mjs";
import { readSemanticPageUnit } from "../../semantic/article/semantic-page-unit.mjs";
import { codeTokenClass } from "../../../render/code/code-palette.mjs";

export const compositionBoundary = () =>
  Object.assign(Error("Native composition requires a closed authenticated delivery unit"), {
    code: "UNIT_DELIVERY_BOUNDARY_REQUIRED",
  });

/** Admission reads only the existing closed unit. It does not depend on how
 * a page later enumerates, spools or publishes that unit's resource closure. */
export async function readCompositionUnit(row, { store, reader, analysisKey, purpose = "page", signal }) {
  const unit = row.block
    ? await readSemanticPageUnit(row.block, row.reference, {
        store,
        cacheRoot: store.root,
        deliveryReader: reader,
        purpose,
        signal,
        analysisKey,
        palette: row.palette?.map((rule) => [rule, codeTokenClass(rule)]),
      })
    : await reader.read(row.reference, { purpose, signal });
  const admitted = purpose === "page" ? nativePageUnitDelivery : nativeUnitDelivery;
  if (
    !admitted(unit?.value, unit?.delivery) ||
    unit.value.closedMarkup !== true ||
    unit.reference.digest !== row.reference.digest ||
    (analysisKey && unit.reference.analysisKey !== analysisKey)
  )
    throw compositionBoundary();
  return unit;
}
