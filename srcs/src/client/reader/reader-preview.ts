import { decorateSemanticText } from "./preferences/reader-text-presentation";
import { syncOutlineDetails } from "./outline/reader-outline-details";

/** Bounded, on-demand content for the reader's shared hover disclosure. */
const previews = new WeakMap<HTMLElement, (signal: AbortSignal) => HTMLElement | Promise<HTMLElement>>();

export function registerReaderPreview(
  owner: HTMLElement,
  render: (signal: AbortSignal) => HTMLElement | Promise<HTMLElement>,
) {
  owner.dataset.readerPreview = "";
  previews.set(owner, render);
}

/** The same authored outline disclosure is used by directory and search rows. */
export function cloneOutlinePreview(row?: HTMLElement | null): HTMLElement | null {
  if (row?.matches(".nav-item")) syncOutlineDetails(row);
  const original = row?.querySelector<HTMLElement>(".toc-details");
  if (!original) return null;
  const body = original.cloneNode(true) as HTMLElement;
  if (!body.querySelector(".reader-info-primary")) {
    const primary = row?.querySelector<HTMLElement>("a [data-symbol-role=primary]");
    if (primary) {
      const copy = primary.cloneNode(true) as HTMLElement;
      copy.classList.add("reader-info-primary");
      body.prepend(copy);
    }
  }
  for (const summary of body.querySelectorAll<HTMLElement>(".toc-section-summary"))
    decorateSemanticText(summary);
  return body;
}

export const readerPreview = (owner: HTMLElement) => previews.get(owner);
export function readerPreviewOwner(target: Element | null) {
  const owner = target?.closest<HTMLElement>("[data-reader-preview]");
  return owner && previews.has(owner) ? owner : null;
}
