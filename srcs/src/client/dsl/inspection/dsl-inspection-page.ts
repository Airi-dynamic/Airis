import { DslInspectionModel, type DslInspectionManifest } from "./dsl-inspection-model";
import { openPrivateDslInspection } from "./dsl-inspection-progress";
import { mountDslInspectionControls, type DslInspectionActions } from "./dsl-inspection-controls";

/** The shared reader owns presentation and navigation. Opening its inspection
 * companion acquires only this tab's progress lease; it neither mounts body
 * fragments nor creates another scrolling or resource-loading mechanism. */
export async function mountDslInspectionPage({
  manifest,
  actions,
  signal,
  base = document.baseURI,
}: {
  manifest: DslInspectionManifest;
  actions: (model: DslInspectionModel) => DslInspectionActions;
  signal: AbortSignal;
  base?: string;
}) {
  signal.throwIfAborted();
  const model = new DslInspectionModel(manifest, base),
    progress = await openPrivateDslInspection(manifest.dataset, signal);
  try {
    signal.throwIfAborted();
    const controls = mountDslInspectionControls({ model, progress, actions: actions(model), signal });
    return { model, ...controls };
  } catch (error) {
    progress.release();
    throw error;
  }
}
