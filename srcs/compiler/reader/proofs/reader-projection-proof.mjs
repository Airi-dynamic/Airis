import { readReaderUnit } from "../../symbols/reader/symbols-reader-unit-proof.mjs";
import { applyNativeReaderSelectionPatch } from "../../symbols/reader/symbols-reader-selection.mjs";
import {
  validNormalizedSection,
  readNormalizedSection,
  assertNormalizedEquivalent,
} from "./reader-normalized-pages.mjs";
export const READER_PROJECTION_KIND = "owned-native-reader-projection";
export const READER_PROJECTION_ASSEMBLY_KIND = "owned-native-reader-projection-assembly";
export function projectedReaderSections(unit, patch) {
  const selected = applyNativeReaderSelectionPatch(unit, patch);
  return {
    ...(unit.kind === "file"
      ? { files: { [unit.name]: unit.file } }
      : { workspaceSymbols: unit.workspaceSymbols }),
    hierarchy: selected.hierarchy,
    boundaries: selected.boundaries,
  };
}
export function validReaderProjection(value, kind, section) {
  const allowed =
    kind === "file" ? ["boundaries", "files", "hierarchy"] : ["boundaries", "hierarchy", "workspaceSymbols"];
  if (section && !allowed.includes(section)) return false;
  const keys = section ? [section] : allowed;
  return (
    value?.schema === "NativeReaderProjection/1" &&
    value.sections &&
    Object.keys(value.sections).sort().join() === keys.join() &&
    keys.every((key) =>
      validNormalizedSection(value.sections[key], key === "boundaries" ? "array" : "object"),
    ) &&
    (!value.sections.files || value.sections.files.records === 1)
  );
}
export function validReaderProjectionAssembly(value, inputs) {
  return (
    value?.schema === "NativeReaderProjectionAssembly/1" &&
    Array.isArray(value.projections) &&
    value.projections.length === inputs.units.length &&
    value.projections.every(
      (item, i) =>
        item.patch?.schema === "NativeReaderSelectionPatch/1" &&
        validReaderProjection(item, inputs.units[i].recipe.kind),
    )
  );
}
export async function scrubReaderProjectionNode(memo, node, value) {
  if (node.recipe?.kind === READER_PROJECTION_ASSEMBLY_KIND) {
    if (!validReaderProjectionAssembly(value, node.recipe.inputs))
      throw Error("invalid completed projection assembly");
    for (const [i, item] of value.projections.entries())
      await scrubReaderProjectionNode(
        memo,
        {
          recipe: {
            kind: READER_PROJECTION_KIND,
            inputs: { ...node.recipe.inputs.units[i], patch: item.patch },
          },
        },
        item,
      );
    return true;
  }
  if (node.recipe?.kind !== READER_PROJECTION_KIND) return false;
  const { unit: descriptor, recipe, patch, section } = node.recipe.inputs;
  if (!validReaderProjection(value, recipe.kind, section))
    throw Error("invalid completed native reader projection");
  const unit = await readReaderUnit(memo.store, descriptor, recipe, { scrub: true }),
    expected = projectedReaderSections(unit, patch);
  for (const [key, section] of Object.entries(value.sections))
    assertNormalizedEquivalent(
      await readNormalizedSection(
        { get: (hash) => memo.store.read("objects", hash) },
        section,
        key === "boundaries" ? "array" : "object",
      ),
      expected[key],
    );
  return true;
}
