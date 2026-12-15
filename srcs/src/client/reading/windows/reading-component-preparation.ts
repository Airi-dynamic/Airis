import {
  prepareDiagramComponents,
  type DiagramPreparationOptions,
} from "../../diagram/scene/diagram-preparation";
import { prepareAnalyticComponents } from "../../figures/analytic-figures";
import { layoutGanttFigures } from "../../figures/gantt/gantt-figures";
import { layoutNativeTextComponents } from "../../figures/layout/custom-block-text-layout";
import { initNumericLayouts } from "../../figures/layout/numeric-layout";
import { initChains } from "../../figures/chain";
import { initOwnershipLinks } from "../../reader/navigation/ownership-links";
import type { PreparedReadingComponents } from "./reading-component";
import { layoutArticleCodeViewport, restoreCodeViews } from "../../code/code-view-state";
import { logicalComponentState } from "../../logical/state/logical-component-state";
import { initReviewDiff } from "../../review/review-diff";

/** Range containers and complete components share the reader's candidate.
 * Native adapters measure only this window; their observers activate after
 * installation. Diagram keeps its existing paged-record implementation. */
export async function prepareReadingComponents(
  root: HTMLElement,
  options: DiagramPreparationOptions,
): Promise<PreparedReadingComponents> {
  const prepared: PreparedReadingComponents[] = [],
    code = [...root.querySelectorAll<HTMLElement>("pre[data-code-artifact]")];
  try {
    options.signal.throwIfAborted();
    for (const host of code) layoutArticleCodeViewport(host, { root, live: options.live });
    initReviewDiff(root, { once: true });
    layoutNativeTextComponents([root]);
    layoutGanttFigures(root);
    await initNumericLayouts(root, { once: true, signal: options.signal });
    await initChains(root, { once: true, signal: options.signal });
    initOwnershipLinks(root, { once: true });
    prepared.push(await prepareAnalyticComponents(root, options));
    prepared.push(await prepareDiagramComponents(root, options));
    if (
      options.document &&
      root.querySelector("pre[data-logical-node],[data-review-diff][data-logical-node]")
    )
      await restoreCodeViews(
        root,
        options.readState ?? logicalComponentState(options.document).read,
        options.signal,
      );
    options.signal.throwIfAborted();
    return {
      validate() {
        options.signal.throwIfAborted();
        for (const candidate of prepared) candidate.validate();
      },
      commit(live) {
        // Installing a prepared subtree can reset native scroll offsets.
        // Restore only this candidate's installed excerpts, after their real
        // reading window exists; retained live editors keep their own camera.
        for (const host of code)
          if (live.contains(host)) {
            layoutArticleCodeViewport(host);
            if (host.dataset.codeScrollLeft !== undefined)
              host.scrollLeft = Number(host.dataset.codeScrollLeft);
          }
        for (const candidate of prepared) candidate.commit(live);
      },
      release() {
        for (const candidate of prepared) candidate.release();
      },
    };
  } catch (error) {
    for (const candidate of prepared) candidate.release();
    throw error;
  }
}
