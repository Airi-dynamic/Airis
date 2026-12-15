import type { LogicalDocument } from "../logical-document";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield";

/** Reading and copying resolve the same placed rich-heading content. */
export async function prepareLogicalHeadings(
  source: LogicalDocument,
  root: HTMLElement,
  signal: AbortSignal,
): Promise<void> {
  const budget = createReaderTaskBudget(signal);
  for (const heading of root.querySelectorAll<HTMLElement>("[data-rich-heading]")) {
    const pause = budget();
    if (pause) await pause;
    const placeholder = heading.querySelector(".section-heading-main[data-rich-heading-placeholder]");
    if (!placeholder) continue;
    const markup = await source.heading(Number(heading.dataset.richHeading), heading.id, signal);
    if (markup !== null) {
      placeholder.outerHTML = markup;
      heading.dataset.richHeadingReady = "1";
    }
  }
}
