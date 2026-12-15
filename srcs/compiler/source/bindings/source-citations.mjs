/** Literal citations are independent of Markdown syntax. Keep their spelling,
 * duplicate occurrences and order; frozen-source validation remains downstream. */
export function* sourceCitationMatches(text) {
  if (!text.includes(":L")) return;
  // Search for the mandatory suffix first. Trying a greedy path at every
  // character of a long identifier can rescan the same run quadratically.
  const suffix =
    /(\.(?:c|cc|cpp|h|hpp|go|proto|py|js|ts|sh)):(L\d+(?:[-–]L?\d+)?(?:,L?\d+(?:[-–]L?\d+)?)*)/gu;
  const pathCharacter = /[\w./+-]/u;
  let cursor = 0;
  for (const match of text.matchAll(suffix)) {
    let index = match.index;
    // A following citation may start immediately after the preceding range.
    while (index > cursor && pathCharacter.test(text[index - 1])) index--;
    if (index === match.index) continue;
    cursor = match.index + match[0].length;
    yield {
      index,
      literal: text.slice(index, cursor),
      source: text.slice(index, match.index + match[1].length),
      lines: match[2],
    };
  }
}

/** SourcePlan spans may split a citation. A line ending cannot occur inside a
 * literal, so retain only the unfinished line rather than joining the document. */
export function* scanSourceCitations(chunks) {
  function* records(text) {
    for (const { literal, source, lines } of sourceCitationMatches(text)) {
      const intervals = lines.split(",").map((interval) => {
        const [first, last = first] = interval.replaceAll("L", "").split(/[-–]/u);
        return [first, last];
      });
      yield { literal, source, first: intervals[0][0], intervals };
    }
  }
  let pending = "";
  for (const chunk of chunks) {
    if (typeof chunk !== "string") throw TypeError("source citation spans must be strings");
    const text = pending + chunk;
    const end = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r")) + 1;
    if (end) yield* records(text.slice(0, end));
    pending = text.slice(end);
  }
  yield* records(pending);
}
