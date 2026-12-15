/** Derived byte-range index over unmodified language-service hints. */
export const INLAY_RANGE_ABI = "reader-inlay-byte-range/1";
export const inlayRangeKey = (offset, ordinal) =>
  String(offset).padStart(16, "0") + ":" + String(ordinal).padStart(10, "0");

export async function readInlayRange(reader, root, { start, end, after = "", limit = 64 }, decode) {
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    typeof after !== "string" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 64
  )
    throw Error("Invalid inlay byte range");
  const lower = inlayRangeKey(start, 0),
    upper = inlayRangeKey(end, 9999999999);
  if (after && (after < lower || after > upper)) throw Error("Invalid inlay range cursor");
  const pending = [root],
    items = [];
  while (pending.length) {
    const node = await reader.read(pending.pop()),
      b = node.inlayRange;
    if (
      node.kind !== "table" ||
      b?.abi !== INLAY_RANGE_ABI ||
      !Number.isSafeInteger(b.count) ||
      b.count < 0 ||
      typeof b.lower !== "string" ||
      typeof b.upper !== "string" ||
      (b.count && b.lower > b.upper)
    )
      throw Error("Invalid inlay range index");
    if (!b.count || b.upper < lower || b.lower > upper || b.upper <= after) continue;
    if (node.entries) {
      if (
        ![true, "reader-records/1"].includes(node.resources) ||
        node.entries.length > 64 ||
        b.count !== node.entries.length
      )
        throw Error("Invalid inlay range leaf");
      let previous;
      for (const [key, ref] of node.entries) {
        if (
          !/^\d{16}:\d{10}$/u.test(key) ||
          (previous !== undefined && previous >= key) ||
          key < b.lower ||
          key > b.upper
        )
          throw Error("Invalid inlay range ordering");
        previous = key;
        if (key < lower || key > upper || key <= after) continue;
        const item = await decode(ref);
        if (
          !Number.isSafeInteger(item.offset) ||
          item.offset < start ||
          item.offset > end ||
          key.slice(0, 16) !== String(item.offset).padStart(16, "0")
        )
          throw Error("Inlay range does not match hint byte position");
        items.push(item);
        if (items.length === limit) return { items, after: key };
      }
    } else {
      const ranges = b.children;
      if (
        !Array.isArray(ranges) ||
        ranges.length > 16 ||
        !node.children ||
        Object.keys(node.children).length !== ranges.length
      )
        throw Error("Invalid inlay range branch");
      let previous,
        count = 0;
      for (const child of ranges) {
        if (
          typeof child.key !== "string" ||
          !node.children[child.key] ||
          typeof child.lower !== "string" ||
          typeof child.upper !== "string" ||
          child.lower > child.upper ||
          (previous !== undefined && previous >= child.lower) ||
          child.lower < b.lower ||
          child.upper > b.upper ||
          !Number.isSafeInteger(child.count) ||
          child.count < 1
        )
          throw Error("Invalid inlay range branch bounds");
        previous = child.upper;
        count += child.count;
      }
      if (count !== b.count) throw Error("Inlay range count mismatch");
      for (const child of [...ranges].reverse())
        if (child.upper >= lower && child.lower <= upper && child.upper > after)
          pending.push(node.children[child.key]);
    }
  }
  return { items, after: null };
}
