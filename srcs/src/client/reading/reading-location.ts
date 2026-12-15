// A closed disclosure keeps its descendants in document order. Skipped layout
// can even retain their old boxes. Only its summary owns a reading position.
export function exposedReadingHeading(heading: HTMLElement): boolean {
  return !heading.closest("[data-section-body][hidden],details:not([open]) > :not(summary)");
}

const summarySelector = "details[data-reader-flow] > summary";

export function readingHeadingBand(heading: Element): Element {
  return heading.closest(summarySelector) ?? heading;
}

/** Find the last heading before the hit-tested reading node in document order.
 * Comparing DOM positions does not expand skipped content-visibility subtrees.
 * The caller supplies only headings that are currently exposed by section folds.
 */
export function headingAtReadingNode(headings: HTMLElement[], node: Element): HTMLElement | null {
  // A section's leading margin and heading band hit their container before
  // its title in DOM order. They still belong to that section, even when an
  // earlier cold estimate had selected a much later mounted heading.
  const head = node.matches("details[data-reader-flow]")
      ? node.querySelector(":scope > summary")
      : (node.closest(summarySelector) ??
        (node.matches("[data-reader-section]")
          ? node.querySelector(":scope > .section-head")
          : node.matches(".section-head")
            ? node
            : null)),
    title = head?.querySelector<HTMLElement>("h1[id],h2[id],h3[id],h4[id],h5[id],h6[id]");
  if (title) node = title;
  let low = 0,
    high = headings.length - 1,
    best = -1;
  while (low <= high) {
    const mid = (low + high) >>> 1,
      heading = headings[mid];
    if (heading === node || !!(heading.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)) {
      best = mid;
      low = mid + 1;
    } else high = mid - 1;
  }
  if (best < 0) return null;
  const preceding = headings[best];
  const ended = preceding.closest("[data-section-explicit-end]");
  if (!ended || ended.contains(node)) return preceding;
  const owner = node.closest<HTMLElement>("[data-reader-section],details[data-reader-flow]");
  const ownerTitle = owner?.querySelector<HTMLElement>(
    ":scope > :is(.section-head,summary) :is(h1,h2,h3,h4,h5,h6)[id]",
  );
  return ownerTitle && headings.includes(ownerTitle) ? ownerTitle : null;
}

/** Reuse a heading-free reading block until the centerline leaves its actual
 * rectangle. Hit testing can prepare the entire mirror paint tree even when
 * hundreds of successive scroll frames remain within the same source block.
 * The caller clears this one-node hint after structural/layout changes.
 */
export function createReadingPointLookup(article: Element) {
  let block: Element | null = null;
  const blocks = "[data-shard],.source-context,.custom-block,pre,table,p,ul,ol,blockquote";
  const headings = "h1[id],h2[id],h3[id],h4[id],h5[id],h6[id]";
  return {
    clear(changed?: Element) {
      if (!changed || !block || changed.contains(block) || block.contains(changed)) block = null;
    },
    at(x: number, y: number, occluded = false): Element | null {
      if (!occluded && block?.isConnected) {
        const rect = block.getBoundingClientRect();
        if (x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom) return block;
      }
      block = null;
      const hit = document.elementFromPoint(x, y);
      // A gap between sections or an unpainted window can expose the article
      // itself. There is no new reading point until its content can be hit.
      if (!hit || hit === article || !article.contains(hit)) return null;
      if (!occluded)
        for (
          let owner = hit.closest(blocks);
          owner && article.contains(owner);
          owner = owner.parentElement?.closest(blocks) ?? null
        ) {
          if (owner.matches(headings) || owner.querySelector(headings)) break;
          block = owner;
        }
      return hit;
    },
  };
}
