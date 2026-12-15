/** Presentation and focus context for the detached, read-only long-chart header.
 * The real header is authoritative; no text cloning or geometry work on hover.
 * Each mirror owns a disconnectable observer, released when its shard evicts.
 */
export function mirrorSwimlaneReadingFocus(
  heads: HTMLElement,
  clone: HTMLElement,
  axis: "swLane" | "mxColumn" = "swLane",
): MutationObserver {
  const sync = () => {
    if (axis === "mxColumn") {
      // Native text preparation commits widths to header descendants after mount.
      // Mirror those attributes without reading geometry or replacing identities.
      const originals = heads.querySelectorAll("*");
      const copies = clone.querySelectorAll("*");
      originals.forEach((node, index) => {
        const copy = copies[index];
        if (!copy) return;
        for (const attribute of ["class", "style"]) {
          const value = node.getAttribute(attribute);
          if (copy.getAttribute(attribute) === value) continue;
          if (value === null) copy.removeAttribute(attribute);
          else copy.setAttribute(attribute, value);
        }
      });
      return;
    }
    const active = new Set(
      [...heads.children]
        .filter((cell) => cell.classList.contains("is-reading-focus"))
        .map((cell) => (cell as HTMLElement).dataset[axis]),
    );
    for (const cell of clone.children)
      cell.classList.toggle("is-reading-focus", active.has((cell as HTMLElement).dataset[axis]));
  };
  const observer = new MutationObserver(sync);
  observer.observe(heads, {
    attributes: true,
    attributeFilter: axis === "mxColumn" ? ["class", "style"] : ["class"],
    subtree: true,
  });
  sync();
  return observer;
}
