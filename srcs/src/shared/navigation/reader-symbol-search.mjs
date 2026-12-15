/** Static name filtering over actual language-service symbols. No source-text
 * search and no claim of reproducing tsserver's live fuzzy navto ranking. */
export const READER_NAME_ABI = "reader-symbol-name-index/1";
export const readerSymbolName = (name) => String(name).normalize("NFKC").toLowerCase();
const upperPrefix = (prefix) => {
  for (let at = prefix.length - 1; at >= 0; at--)
    if (prefix.charCodeAt(at) !== 65535)
      return prefix.slice(0, at) + String.fromCharCode(prefix.charCodeAt(at) + 1);
  return null;
};

/** Ordered CAS tree has authenticated lexical bounds. Query work is bounded
 * by prefix length, tree depth and the requested page, not all project files. */
export async function searchReaderSymbols(
  reader,
  root,
  { prefix = "", after = "", limit = 64 } = {},
  decode,
) {
  if (
    typeof prefix !== "string" ||
    prefix.length > 256 ||
    typeof after !== "string" ||
    after.length > 8192 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 64
  )
    throw Error("Invalid static symbol name query");
  const lower = readerSymbolName(prefix),
    upper = upperPrefix(lower);
  if (lower.length > 256 || (after && !after.startsWith(lower)))
    throw Error("Invalid static symbol name cursor or normalized prefix");
  const pending = [root],
    items = [];
  let complete,
    examined = 0;
  while (pending.length) {
    if (++examined > 4096) throw Error("Static symbol search route budget exceeded");
    const ref = pending.pop(),
      node = await reader.read(ref),
      bounds = node.search;
    if (
      node.kind !== "table" ||
      bounds?.abi !== READER_NAME_ABI ||
      !Number.isSafeInteger(bounds.count) ||
      bounds.count < 0 ||
      typeof bounds.complete !== "boolean" ||
      typeof bounds.lower !== "string" ||
      typeof bounds.upper !== "string" ||
      (bounds.count && bounds.lower > bounds.upper)
    )
      throw Error("Invalid static symbol search tree");
    complete ??= bounds.complete;
    if (complete !== bounds.complete) throw Error("Conflicting static symbol catalog coverage");
    if (
      !bounds.count ||
      bounds.upper < lower ||
      (upper !== null && bounds.lower >= upper) ||
      bounds.upper <= after
    )
      continue;
    if (node.entries) {
      if (
        ![true, "reader-records/1"].includes(node.resources) ||
        node.entries.length > 64 ||
        bounds.count !== node.entries.length
      )
        throw Error("Invalid static symbol name leaf");
      let previous;
      for (const [key, target] of node.entries) {
        if (
          typeof key !== "string" ||
          (previous !== undefined && previous >= key) ||
          key < bounds.lower ||
          key > bounds.upper
        )
          throw Error("Unordered static symbol names");
        previous = key;
        if (key <= after || !key.startsWith(lower)) continue;
        items.push(await decode(target));
        if (items.length === limit)
          return {
            status: "result",
            items,
            after: key,
            complete,
            matchMode: "name-prefix",
            scope: "language-service-symbol-catalog",
          };
      }
    } else {
      const ranges = bounds.children;
      if (
        !Array.isArray(ranges) ||
        ranges.length > 16 ||
        !node.children ||
        Object.keys(node.children).length !== ranges.length
      )
        throw Error("Invalid static symbol name branches");
      let previous,
        count = 0;
      for (const range of ranges) {
        if (
          typeof range.key !== "string" ||
          !node.children[range.key] ||
          typeof range.lower !== "string" ||
          typeof range.upper !== "string" ||
          range.lower > range.upper ||
          (previous !== undefined && previous >= range.lower) ||
          range.lower < bounds.lower ||
          range.upper > bounds.upper ||
          !Number.isSafeInteger(range.count) ||
          range.count < 1
        )
          throw Error("Invalid static symbol name branch bounds");
        previous = range.upper;
        count += range.count;
      }
      if (count !== bounds.count) throw Error("Static symbol name count mismatch");
      for (const range of [...ranges].reverse())
        if (range.upper >= lower && (upper === null || range.lower < upper) && range.upper > after)
          pending.push(node.children[range.key]);
    }
  }
  return {
    status: items.length ? "result" : complete ? "queried-empty" : "not-covered",
    items,
    after: null,
    complete,
    matchMode: "name-prefix",
    scope: "language-service-symbol-catalog",
    ...(complete ? {} : { reason: "partial-language-service-symbol-catalog" }),
  };
}
