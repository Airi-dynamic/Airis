import { sectionSourceLocations } from "../source/source-location-summary.mjs";

/** Presentation-only outline. Stable section/owner identifiers never depend on a view. */
export const READER_NAVIGATION_VERSION = 1;

/** Number every visible heading, keeping authored Section numbers intact.
 * Missing heading levels do not manufacture empty zero-number ancestors.
 * @param {*} toc
 * @param {{get(key: string): number | undefined, set(key: string, value: number): unknown}} [counts]
 */
export function* numberedReaderOutline(toc, counts = new Map()) {
  const stack = [];
  for (const item of toc) {
    while (
      stack.length &&
      (item.parent === undefined ? stack.at(-1).depth >= item.depth : stack.at(-1).slug !== item.parent)
    )
      stack.pop();
    const parent = stack.at(-1),
      key = parent?.slug ?? "",
      ordinal = (counts.get(key) ?? 0) + 1;
    const number = item.number || (parent ? parent.number + "." : "") + ordinal;
    const explicit = /(?:^|\.)([1-9]\d*)$/u.exec(number);
    counts.set(key, explicit ? Number(explicit[1]) : ordinal);
    const row = { ...item, number };
    stack.push(row);
    yield row;
  }
}

export function numberReaderOutline(toc) {
  return [...numberedReaderOutline(toc)];
}

/** The same section projection for array and row consumers. */
export function* readerNavigationRows(toc, counts) {
  const stack = [];
  for (const item of numberedReaderOutline(toc, counts)) {
    while (
      stack.length &&
      (item.parent === undefined ? stack.at(-1).depth >= item.depth : stack.at(-1).id !== item.parent)
    )
      stack.pop();
    const part = item.readingPart ?? stack.at(-1)?.part ?? "overview";
    const section = {
      id: item.slug,
      depth: item.depth,
      parent: stack.at(-1)?.id ?? null,
      part,
      title: item.topic ? `${item.number} · ${item.topic}` : item.text,
      presentation: {
        number: item.number,
        topic: item.topic ?? item.text,
        summary: item.summary,
        primarySymbol: item.primarySymbol,
        secondarySymbols: item.secondarySymbols,
        files:
          item.depth > 1
            ? [...new Set(sectionSourceLocations(item.files, item.locations).map(({ file }) => file))]
            : [],
      },
      files: [...new Set([...(item.files ?? []), ...(item.locations ?? []).map((row) => row.file)])],
    };
    stack.push(section);
    yield { item, section };
  }
}

export function createReaderNavigation(toc, sources = {}) {
  const sections = Array.from(readerNavigationRows(toc), (row) => row.section);
  return {
    version: READER_NAVIGATION_VERSION,
    sections,
    scopes: sources.scopes ?? [],
    files: sources.files ?? [],
    repositories: sources.repositories ?? [],
    diagnostics: sources.diagnostics ?? [],
  };
}

/** Multiple aliases are admitted at compile time; browser keys are immutable identities. */
export function sourceFileKey(source, revision, file) {
  return JSON.stringify([source, revision, file]);
}
