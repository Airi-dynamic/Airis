import { cancelPointersWithin } from "../../overlay/pointer-ownership";
import { initCustomBlockTextLayout } from "../../figures/layout/custom-block-text-layout";
import {
  initAnalyticFigures,
  layoutAnalyticFigures,
  disposeAnalyticFigures,
} from "../../figures/analytic-figures";
import { initGanttFigures, layoutGanttFigures } from "../../figures/gantt/gantt-figures";
import { initNumericLayouts, disposeNumericLayouts } from "../../figures/layout/numeric-layout";
import { initChains, disposeChains } from "../../figures/chain";
import { initOwnershipLinks, disposeOwnershipLinks } from "../../reader/navigation/ownership-links";
import { ensureDiagramRuntime } from "../../diagram/diagram-runtime";
import { activateDeferredVisualLayouts } from "./deferred-layout";
import { containsLayoutOwner } from "./layout-participants";

let textOwnersReady: Promise<void> | undefined;
type VisualScope = { content: Node | null; lifetime: AbortController; job: Promise<void> };
const scopes = new WeakMap<HTMLElement, VisualScope>();

function waitForPreparation(job: Promise<void>, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (!signal) return job;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void job.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** Install the document's delegated controllers and text-layout observer once,
 * before any shard can ask its newly materialized children to become ready. */
export function initDocumentVisualLayouts(content: HTMLElement): Promise<void> {
  if (textOwnersReady) return textOwnersReady;
  initAnalyticFigures(content);
  initGanttFigures(content);
  textOwnersReady = initCustomBlockTextLayout(content);
  // The boot owner awaits this promise after its other shell work. A shard may
  // arrive first, but it must not turn an early failure into an unhandled one.
  void textOwnersReady.catch(() => {});
  return textOwnersReady;
}

/** Boot, destination warming and passive materialization start the same real
 * owners. In particular a Diagram API loaded by a mirror still needs a source
 * mount. Waiting for ready before this step creates a startup dependency cycle. */
export async function prepareDocumentVisualLayouts(
  root: HTMLElement,
  { activateDeferred = true, signal }: { activateDeferred?: boolean; signal?: AbortSignal } = {},
): Promise<void> {
  signal?.throwIfAborted();
  const content = root.firstChild;
  let scope = scopes.get(root);
  if (!scope || scope.content !== content) {
    scope?.lifetime.abort();
    const current: VisualScope = { content, lifetime: new AbortController(), job: Promise.resolve() };
    scopes.set(root, current);
    const owned = current.lifetime.signal;
    current.job = (async () => {
      await textOwnersReady;
      owned.throwIfAborted();
      if (!root.isConnected || root.firstChild !== content || !containsLayoutOwner(root)) return;
      layoutGanttFigures(root);
      await Promise.all([
        layoutAnalyticFigures(root, { signal: owned }),
        initNumericLayouts(root, { signal: owned }),
        initChains(root, { signal: owned }),
        containsLayoutOwner(root, "[data-diagram]")
          ? ensureDiagramRuntime().then(() => {
              owned.throwIfAborted();
              return window.__airiDiagramMount!(root, { signal: owned });
            })
          : Promise.resolve(),
      ]);
      owned.throwIfAborted();
      if (root.isConnected && root.firstChild === content) initOwnershipLinks(root);
    })().catch((error) => {
      if (owned.aborted) return;
      current.lifetime.abort(error);
      if (scopes.get(root) === current) scopes.delete(root);
      throw error;
    });
    scope = current;
  }
  // Navigation owns only its wait. Materialization and another navigation may
  // still need this content; eviction owns cancellation of its actual layouts.
  await waitForPreparation(scope.job, signal);
  signal?.throwIfAborted();
  if (scope.lifetime.signal.aborted || root.firstChild !== content) return;
  if (activateDeferred) await waitForPreparation(activateDeferredVisualLayouts(root), signal);
}

export function disposeDocumentVisualLayouts(root: HTMLElement): void {
  cancelPointersWithin(root);
  scopes.get(root)?.lifetime.abort();
  scopes.delete(root);
  disposeOwnershipLinks(root);
  disposeNumericLayouts(root);
  disposeChains(root);
  disposeAnalyticFigures(root);
  window.__airiDiagramUnmount?.(root);
}
