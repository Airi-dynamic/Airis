import { readStoredSearchProjectionHeader, readStoredSearchProjectionParts } from "./search-projection.mjs";

/** Walk the typed private closure without expanding a page's corpus. A source
 * composition owns its part headers and original record trees; restoring or
 * retaining it must not replay their records through the search assembler. */
export async function visitSearchProjectionResources(store, reference, { signal } = {}) {
  const seen = new Set();
  const missing = () =>
    Object.assign(Error("Search projection resource is unavailable"), {
      code: "SEARCH_PROJECTION_UNAVAILABLE",
    });
  const records = async (root) => {
    const pending = root ? [root] : [];
    while (pending.length) {
      signal?.throwIfAborted();
      const ref = pending.pop();
      if (seen.has(ref.body)) continue;
      seen.add(ref.body);
      const bytes = await store.get(ref.body);
      if (!bytes) throw missing();
      const node = JSON.parse(bytes);
      if (node.version !== 1) throw Error("Invalid search record closure");
      if (node.kind === "search-record-leaf") {
        if (!Array.isArray(node.rows) || node.rows.length !== ref.count)
          throw Error("Invalid search record leaf");
      } else if (node.kind === "search-record-node") {
        if ((node.left?.count ?? 0) + 1 + (node.right?.count ?? 0) !== ref.count)
          throw Error("Invalid search record branch");
        if (node.right) pending.push(node.right);
        if (node.left) pending.push(node.left);
      } else throw Error("Invalid search record kind");
    }
  };
  const visit = async (ref) => {
    signal?.throwIfAborted();
    if (seen.has(ref.body)) return;
    seen.add(ref.body);
    const header = await readStoredSearchProjectionHeader(store, ref, { signal });
    if (header.format === 3) {
      for await (const part of readStoredSearchProjectionParts(store, header, { signal }))
        await visit(part.projection);
    } else if (header.format === 2) await records(header.root);
  };
  await visit(reference);
}
