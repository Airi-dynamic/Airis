/** Shared readiness contract for reading, materialization and visual audits.
 * Presence of DOM nodes is not a successful layout. Deferred blocks are not
 * forced into memory, and failed geometry remains distinguishable from ready.
 */
import { waitForLayoutFonts } from "../reading/layout/layout-font-readiness";
import {
  layoutParticipants,
  DSL_LAYOUT_SELECTOR,
  containingLayoutOwner,
} from "../reading/layout/layout-participants";
function layoutIssueDescription(nodes: HTMLElement[]): string {
  return nodes
    .slice(0, 3)
    .map((node) =>
      JSON.stringify({
        tag: node.tagName.toLowerCase(),
        id: node.id,
        class: node.className,
        state: { ...node.dataset },
        text: node.textContent?.trim().slice(0, 160),
      }),
    )
    .join("; ");
}
export function collectDslLayoutIssues(root: ParentNode) {
  const pending: HTMLElement[] = [],
    failed: HTMLElement[] = [];
  for (const { selector, ready } of layoutParticipants) {
    const containing = containingLayoutOwner(root);
    const nodes = [
      ...(containing?.matches(selector) ? [containing] : []),
      ...(root instanceof HTMLElement && root.matches(selector) ? [root] : []),
      ...root.querySelectorAll<HTMLElement>(selector),
    ];
    for (const node of nodes) {
      if (node.dataset.visualLayoutFailed === "true" || node.classList.contains("has-runtime-error")) {
        failed.push(node);
        continue;
      }
      if (node.dataset.visualLayoutDeferred === "true") continue;
      if (!node.matches(ready) || node.dataset.dslLayoutPending || node.dataset.visualLayoutPending)
        pending.push(node);
    }
  }
  return { pending, failed };
}
export async function waitForDslLayout(
  root: ParentNode,
  timeoutMs = 10000,
  options: { allowDiagramErrors?: boolean; onFrame?: () => void; signal?: AbortSignal } = {},
): Promise<void> {
  options.signal?.throwIfAborted();
  // Only visual owners need this readiness barrier. Ordinary prose can render
  // with the browser's fallback fonts while its web fonts are in flight.
  const containing = containingLayoutOwner(root);
  const owners = containing
    ? [containing]
    : root instanceof HTMLElement && root.matches(DSL_LAYOUT_SELECTOR)
      ? [root]
      : [...root.querySelectorAll<HTMLElement>(DSL_LAYOUT_SELECTOR)];
  if (!owners.length) return;
  await waitForLayoutFonts(owners, undefined, options.signal);
  options.signal?.throwIfAborted();
  // `timeoutMs` bounds a stalled barrier, not a healthy one. A cold diagram
  // runtime is a multi-megabyte download; each retired pending owner proves
  // progress, so the wait re-arms and a slow link settles instead of being
  // reported as a failure while bytes are still arriving. An owner that never
  // changes still expires on the original budget.
  let deadline = performance.now() + timeoutMs;
  let previous = Infinity;
  let stable = 0;
  while (performance.now() < deadline) {
    await new Promise<void>((resolve) => {
      // Background tabs suspend rAF; readiness must still settle or time out.
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cancelAnimationFrame(frame);
        resolve();
      };
      const timer = window.setTimeout(done, document.hidden ? 20 : 250);
      const frame = requestAnimationFrame(done);
    });
    options.signal?.throwIfAborted();
    options.onFrame?.();
    const { pending, failed } = collectDslLayoutIssues(root);
    const errors = options.allowDiagramErrors
      ? failed.filter((node) => !node.matches("[data-diagram].has-runtime-error"))
      : failed;
    if (errors.length)
      throw new Error(`DSL layout failed (${errors.length}): ${layoutIssueDescription(errors)}`);
    // A smaller outstanding set means this frame advanced, whatever the wall clock.
    const outstanding = pending.length + failed.length;
    if (outstanding < previous) deadline = performance.now() + timeoutMs;
    previous = outstanding;
    stable = pending.length ? 0 : stable + 1;
    if (stable >= 3) return;
  }
  const pending = collectDslLayoutIssues(root).pending;
  throw new Error(`DSL layout timeout (${pending.length} pending): ${layoutIssueDescription(pending)}`);
}
