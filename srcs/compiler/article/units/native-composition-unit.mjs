import { nativePageUnitDelivery, unitDeliveryResource } from "./unit-delivery-reader.mjs";
import { logicalOutputEntries } from "../../logical/storage/logical-output-entries.mjs";
import { compositionBoundary } from "./native-composition-unit-reader.mjs";
export { compositionBoundary, readCompositionUnit } from "./native-composition-unit-reader.mjs";

export async function includeCompositionDependencies({
  outputs,
  unit,
  store,
  catalog,
  signal,
  nativeProgram = false,
}) {
  if (outputs)
    for await (const [file, hash] of logicalOutputEntries(store, outputs, signal)) {
      signal?.throwIfAborted();
      if (catalog.get(file) !== hash && !(await store.has(hash)))
        throw Object.assign(Error("Native composition resource unavailable: " + file), {
          code: "LOGICAL_OUTPUTS_UNAVAILABLE",
        });
      catalog.includeOutput(file, hash);
    }
  if (!unit) return;
  if (!nativePageUnitDelivery(unit.value, unit.delivery)) throw compositionBoundary();
  const nativeBodies = nativeProgram
    ? new Set(unit.delivery.parts.filter((part) => part.kind === "shard").map((part) => part.body))
    : null;
  for (const resource of unit.delivery.resources) {
    signal?.throwIfAborted();
    // The native emitter publishes the placed body actually named by each
    // shard descriptor; the unplaced source bytes remain privately owned by
    // its program, rather than leaking unused bodies into every page pack.
    if (nativeBodies?.has(resource.body)) continue;
    const retained = await unitDeliveryResource(unit.resource(resource.body));
    if (!retained || retained.body !== resource.body || retained.bytes !== resource.bytes)
      throw compositionBoundary();
    catalog.include(resource.body);
  }
}
