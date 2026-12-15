import { OutlineViewport } from "./reader-outline-navigation";
import { TocRecord } from "./toc-records";

const surfaces = new WeakMap<HTMLElement, ReturnType<OutlineViewport["surface"]>>();

export function chapterOutlineSurface(nav: HTMLElement) {
  return surfaces.get(nav);
}

/** A collection is a flat outline. Keep all titles searchable while only
 * the viewport's rows are mounted. The links keep their native navigation. */
export function initChapterOutline(pane: HTMLElement) {
  const nav = pane.querySelector<HTMLElement>("[data-reader-collection-outline]");
  if (!nav) return;
  const rows = [...nav.querySelectorAll<HTMLElement>(".nav-item")];
  const records = rows.map((row) => {
    const record = TocRecord.fromElement(row);
    record.leaf = true;
    return { record, title: row.dataset.tocSearchText ?? "" };
  });
  const items = records.map(({ record }) => record);
  const current = rows.findIndex((row) => row.querySelector('a[aria-current="page"]'));
  const viewport = new OutlineViewport(nav, items);
  viewport.setActive(items[current]?.id ?? "");
  surfaces.set(nav, viewport.surface());
  viewport.refresh(items);
  let open = !pane.inert;
  addEventListener("airi:right-visibility", (event) => {
    // The overlay can become interactive without changing the viewport size.
    const next = Boolean((event as CustomEvent).detail.open);
    if (next && !open) viewport.refresh(items);
    open = next;
  });
  return (matches: (title: string) => boolean) => {
    let changed = false;
    for (const { record, title } of records) {
      const hidden = !matches(title);
      changed ||= record.hidden !== hidden;
      record.hidden = hidden;
    }
    if (changed) {
      viewport.refresh(items);
      dispatchEvent(new Event("airi:right-results-layout"));
    }
  };
}
