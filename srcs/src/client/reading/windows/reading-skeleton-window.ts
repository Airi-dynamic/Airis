import { measureVirtualBox } from "../../virtual/virtual-box";

type Section = {
  node: HTMLElement;
  children: Section[];
  saved?: DocumentFragment;
  style?: Array<[string, string, string]>;
};
const properties = ["height", "min-height", "box-sizing", "margin-top", "margin-bottom"];
/** Preview-only tree window. Retain the real ancestor shells and measured margin
 * struts; detached branches own no layout objects until their interval is read.
 * This never modifies the actual reader or invents a new section coordinate. */
export function createReadingSkeletonWindow(article: HTMLElement, canDetach: (node: HTMLElement) => boolean) {
  const roots: Section[] = [],
    records = new Map<HTMLElement, Section>();
  for (const node of article.querySelectorAll<HTMLElement>("[data-reader-section]")) {
    const row: Section = { node, children: [] };
    records.set(node, row);
    const parent = node.parentElement?.closest<HTMLElement>("[data-reader-section]"),
      owner = parent && records.get(parent);
    (owner ? owner.children : roots).push(row);
  }
  function probe(row: Section, phase: string) {
    const state = window as any;
    if (state.__airiReadingProbeSection !== row.node.dataset.readerSection) return;
    const rows = [
      row.node,
      ...row.node.querySelectorAll<HTMLElement>(
        "[data-reader-section],.section-body,h1,h2,h3,h4,h5,h6,[data-shard]",
      ),
    ].map((node) => {
      const r = node.getBoundingClientRect(),
        s = getComputedStyle(node);
      return {
        id: node.id || node.dataset.readerSection,
        tag: node.tagName,
        cls: node.className,
        h: r.height,
        mt: s.marginTop,
        mb: s.marginBottom,
        pt: s.paddingTop,
        pb: s.paddingBottom,
        style: node.getAttribute("style"),
        slot: node.hasAttribute("data-reading-skeleton-slot"),
      };
    });
    const history = (state.__airiReadingSectionProbe ??= []);
    history.push({ phase, rows });
    if (history.length > 8) history.shift();
  }
  function restore(row: Section) {
    if (!row.saved) return;
    const debug = (window as any).__airiReadingDebug;
    const before = debug ? row.node.getBoundingClientRect().height : 0;
    probe(row, "before-restore");
    for (const [name, value, priority] of row.style!)
      value ? row.node.style.setProperty(name, value, priority) : row.node.style.removeProperty(name);
    row.node.append(row.saved);
    row.saved = undefined;
    row.style = undefined;
    delete row.node.dataset.readingSkeletonSlot;
    // These are the same retained nodes, not a rematerialized payload. Keep
    // their controls and lifecycle state intact across a preview-only detach.
    probe(row, "after-restore");
    if (debug) {
      const history = ((window as any).__airiReadingSkeletonChanges ??= []);
      history.push({
        section: row.node.dataset.readerSection,
        before,
        after: row.node.getBoundingClientRect().height,
      });
      if (history.length > 32) history.shift();
    }
  }
  return {
    update(from: number, height: number) {
      let restored = 0;
      const origin = article.getBoundingClientRect().top,
        lo = from - 1024,
        hi = from + height + 1024;
      const freeze: Array<{ row: Section; box: ReturnType<typeof measureVirtualBox> }> = [];
      // Restore one depth together. Restoring a parent changes style/layout state;
      // a recursive read immediately afterwards used to force native layout for
      // every sibling. Keep the real tree and boxes, but pay at most one flush per
      // restored depth rather than one per section.
      let frontier = roots;
      while (frontier.length) {
        const next: Section[] = [],
          restoring: Section[] = [];
        for (const row of frontier) {
          const rect = row.node.getBoundingClientRect(),
            top = rect.top - origin,
            bottom = rect.bottom - origin;
          if (!rect.height) continue;
          if (bottom < lo || top > hi) {
            if (!row.saved && canDetach(row.node)) freeze.push({ row, box: measureVirtualBox(row.node) });
            continue;
          }
          if (row.saved) {
            restored++;
            restoring.push(row);
          }
          next.push(...row.children);
        }
        for (const row of restoring) restore(row);
        frontier = next;
      }
      // Measurements precede writes so a run of distant siblings costs one layout.
      for (const { row, box } of freeze) {
        probe(row, "before-freeze");
        row.style = properties.map((name) => [
          name,
          row.node.style.getPropertyValue(name),
          row.node.style.getPropertyPriority(name),
        ]);
        // Do not emit payload eviction: its owners legitimately remove toolbar
        // controls, but those controls are part of this retained layout snapshot.
        row.saved = article.ownerDocument.createDocumentFragment();
        while (row.node.firstChild) row.saved.append(row.node.firstChild);
        row.node.style.setProperty("box-sizing", "border-box", "important");
        row.node.style.setProperty("height", box.height + "px", "important");
        row.node.style.setProperty("min-height", "0", "important");
        row.node.style.setProperty("margin-top", box.before + "px", "important");
        row.node.style.setProperty("margin-bottom", box.after + "px", "important");
        row.node.dataset.readingSkeletonSlot = "";
      }
      return restored;
    },
  };
}
