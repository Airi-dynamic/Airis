import { LogicalUnitView, logicalUnitNeedsStructure } from "./logical-unit-view.mjs";
import { readSemanticBlockStructure } from "../../semantic/blocks/semantic-block-preparation.mjs";

/** Parent preparation owns native lowering. Structural writers consume its
 * view and never choose a second lowering implementation of their own. */
export async function prepareLogicalUnitView(placed, { store, signal, onStructure }) {
  const { unit, block, firstShard = 0, edits = [] } = placed;
  let structure = unit.value.shard;
  if (!structure && logicalUnitNeedsStructure(unit)) {
    const loaded = await readSemanticBlockStructure(store, block, unit.reference, { signal });
    structure = loaded.shard;
    onStructure?.(loaded.bytes);
  }
  return new LogicalUnitView(unit, { firstShard, edits }, structure);
}
