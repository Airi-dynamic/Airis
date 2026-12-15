/** @typedef {{file: string, lines: string[]}} SourceLocation */

/** Keep manual file hints for sections without an excerpt for that file. */
export function sectionSourceLocations(files = [], locations = []) {
  const bound = new Set(locations.map(({ file }) => file.replace(/^(before|after):/u, "")));
  return [...locations, ...files.filter((file) => !bound.has(file)).map((file) => ({ file, lines: [] }))];
}

/** Read the original ranges, including rows published before grouped details. */
export function tocSourceLocations(filesJSON, locationsJSON, linesJSON) {
  const list = (value) => {
    if (!value) return [];
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };
  const isText = (value) => typeof value === "string" && value.length > 0;
  const files = list(filesJSON).filter(isText);
  const locations = list(locationsJSON).filter(
    (row) => isText(row?.file) && Array.isArray(row.lines) && row.lines.every(isText),
  );
  if (!locations.length && files.length === 1)
    return [{ file: files[0], lines: list(linesJSON).filter(isText) }];
  return sectionSourceLocations(files, locations);
}

/** Coarse heading labels only; excerpt bindings retain their exact ranges.
 * @param {Iterable<SourceLocation>} locations
 */
export function summarizeSourceLocations(locations) {
  const files = new Map();
  for (const { file, lines } of locations) {
    const ranges = files.get(file) ?? [];
    for (const token of lines) {
      for (const match of token.matchAll(/L(\d+)(?:-L?(\d+))?/gu)) {
        const a = Number(match[1]),
          b = Number(match[2] ?? match[1]);
        ranges.push({ start: Math.min(a, b), end: Math.max(a, b) });
      }
    }
    files.set(file, ranges);
  }
  return [...files].map(([file, ranges]) => {
    const merged = [];
    for (const range of ranges.sort((a, b) => a.start - b.start || a.end - b.end)) {
      const previous = merged.at(-1);
      const gap = previous ? range.start - previous.end - 1 : Infinity;
      // Join tiny gaps, or a short omission within a dense stretch of code.
      // The cap prevents a long chapter from swallowing distant functions.
      const dense =
        previous &&
        gap <= 20 &&
        gap <= (previous.end - previous.start + 1 + range.end - range.start + 1) * 0.15;
      if (previous && (gap <= 5 || dense)) previous.end = Math.max(previous.end, range.end);
      else merged.push({ ...range });
    }
    return {
      file,
      lines: merged.map(({ start, end }) => (start === end ? `L${start}` : `L${start}-L${end}`)),
    };
  });
}
