import { preparedArticleUnitAt } from "../../semantic/article/semantic-page-state.mjs";
import { nativeSearchProjectionPlan } from "../../search/projection/search-projection-plan.mjs";
import { validateUnitSelection } from "../../kernel/unit-demand-runtime.mjs";
import { placeUnitDelivery, unitOwnerBindingsAvailable } from "./unit-delivery.mjs";
const unsupported = () =>
  Object.assign(Error("unit demand requires a certified closed-unit placement"), {
    code: "UNIT_DELIVERY_BOUNDARY_REQUIRED",
    statusCode: 409,
  });

/** A scoped export of the canonical placement, not a second page compiler.
 * It intentionally carries neither a full search receipt nor a page/reading
 * manifest. The caller authenticates the selected resource closure before
 * publishing. Global analysis may still be required for owner allocation. */
export function selectUnitDeliveries(root, projection, selection, { assemblyState, work, onWork } = {}) {
  if (!root || !nativeSearchProjectionPlan(projection)) throw unsupported();
  const ordinals = validateUnitSelection(selection, root.count);
  let visited = 0;
  const selectedUnits = ordinals.map((ordinal) => {
    const { unit, htmlOffset, firstShard } = preparedArticleUnitAt(root, ordinal, () => visited++);
    const edits = projection.editsForUnit(ordinal);
    if (!unit.delivery || !unit.reference || !unitOwnerBindingsAvailable(unit.delivery, edits))
      throw unsupported();
    const resources = [];
    const placement = {
      edits,
      firstShard,
      emitReference: (body, bytes, kind) => {
        const file = kind + "/" + body + ".bin";
        resources.push({ file, body, bytes });
        return file;
      },
    };
    const placed = assemblyState
      ? assemblyState.place(ordinal, unit.delivery, placement, work)
      : placeUnitDelivery(unit.delivery, placement);
    return {
      ordinal,
      occurrence: unit.occurrence,
      htmlOffset,
      firstShard,
      html: placed.html,
      shards: placed.shards,
      search: projection.recordsForUnit(ordinal),
      resources,
      reference: unit.reference,
    };
  });
  onWork?.({
    unitDeliverySelected: selectedUnits.length,
    unitDeliveryPlaced: selectedUnits.length,
    unitDeliverySelectionNodesVisited: visited,
    unitDeliveryBodyReads: 0,
    unitDeliveryResidentHtmlUnits: selectedUnits.reduce((sum, row) => sum + row.html.length, 0),
  });
  return {
    version: 1,
    scope: "selected-units",
    totalUnits: root.count,
    selectedUnits,
    sections: projection.sections,
  };
}
