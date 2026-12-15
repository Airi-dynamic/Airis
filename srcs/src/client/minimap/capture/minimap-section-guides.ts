const shellsByFragment = new WeakMap<HTMLElement, Map<string, HTMLElement>>();

function sectionShells(fragment: HTMLElement): Map<string, HTMLElement> {
  const cached = shellsByFragment.get(fragment);
  if (cached) return cached;
  const shells = new Map<string, HTMLElement>();
  for (
    let node = fragment.querySelector<HTMLElement>("[data-minimap-content-root]")?.parentElement;
    node && node !== fragment;
    node = node.parentElement
  ) {
    if (!node.classList.contains("reader-section")) continue;
    const owner = node.dataset.readerSection ?? node.dataset.minimapOriginId;
    if (owner) shells.set(owner, node);
  }
  shellsByFragment.set(fragment, shells);
  return shells;
}

/** Adjacent fragments keep independent copies of their section ancestors.
 * Extend the next copy over the intervening space for shared ancestors only. */
export function bridgeMinimapSectionGuides(element: HTMLElement, previous?: HTMLElement, gap = 0): void {
  const before = gap > 0 && previous ? sectionShells(previous) : undefined;
  for (const [owner, shell] of sectionShells(element)) {
    if (before?.has(owner)) {
      const height = Math.round(gap * 64) / 64 + "px";
      if (shell.style.getPropertyValue("--minimap-section-gap") !== height)
        shell.style.setProperty("--minimap-section-gap", height);
      if (!shell.hasAttribute("data-minimap-section-gap")) shell.setAttribute("data-minimap-section-gap", "");
    } else if (shell.hasAttribute("data-minimap-section-gap")) {
      shell.removeAttribute("data-minimap-section-gap");
      shell.style.removeProperty("--minimap-section-gap");
    }
  }
}
