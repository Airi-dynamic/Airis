/** Layout owners shared by document preparation, readiness and native mirrors.
 * A runtime API being loaded is not a committed instance of one of these owners. */
export const layoutParticipants = [
  {
    kind: "text",
    selector:
      ".custom-block.callchain,.custom-block.filetree,.custom-block.ownership,.custom-block.timeline,.custom-block.swimlane,.custom-block.matrix,.custom-block.bytelayout",
    ready: "[data-dsl-layout-ready='true']",
  },
  {
    kind: "numeric",
    selector: ".gauge:not([data-diagram]),.bl-bit-layout,.bl-group",
    ready: "[data-numeric-layout-ready='true']",
  },
  { kind: "analytic", selector: "[data-figure]", ready: "[data-figure-ready='true']" },
  { kind: "gantt", selector: "[data-gantt]", ready: "[data-gantt-ready='true']" },
  { kind: "chain", selector: "[data-chain]", ready: "[data-ch-ready='true']" },
  { kind: "ownership", selector: ".own-canvas.has-links", ready: "[data-own-links-ready='true']" },
  { kind: "diagram", selector: "[data-diagram]", ready: ".is-layout-ready:not(.is-layout-pending)" },
] as const;

export const DSL_LAYOUT_SELECTOR = layoutParticipants.map((owner) => owner.selector).join(",");
export const ASYNC_LAYOUT_SELECTOR = layoutParticipants
  .filter((owner) => owner.kind !== "text")
  .map((owner) => owner.selector)
  .join(",");

/** Analytic stages may be delivered through transparent content wrappers.
 * Their containing controller owns newly mounted members as well as its shell.
 * Other adapters retain their existing scope until they support that lifecycle. */
export function containingLayoutOwner(root: ParentNode): HTMLElement | null {
  return root instanceof HTMLElement
    ? (root.parentElement?.closest<HTMLElement>("[data-figure]") ?? null)
    : null;
}

export function containsLayoutOwner(root: ParentNode, selector = DSL_LAYOUT_SELECTOR): boolean {
  return !!(
    (root instanceof Element && root.matches(selector)) ||
    root.querySelector(selector) ||
    containingLayoutOwner(root)?.matches(selector)
  );
}
