import { isDeepStrictEqual } from "node:util";
import { searchBlockDelta } from "./search-block-delta.mjs";

const address = (body) => typeof body === "string" && /^[a-f0-9]{64}$/u.test(body);
const validRef = (ref) =>
  ref === null || (address(ref?.body) && Number.isSafeInteger(ref.count) && ref.count > 0);
const count = (ref) => ref?.count ?? 0;
const MAX_NODE_PAIRS = 32;
const MAX_READ_BYTES = 4 * 2 ** 20;
const MAX_TOUCHED = 256;
const MAX_LEAF_ROWS = 128;

/** Compare text changes between an accepted projection and a restored projection
 * whose entire CAS closure was already verified under the current reader lease.
 * Equal subtrees inherit that verification. The accepted projection supplies
 * row identity and section order, which this path requires both trees to retain. */
export async function restoredSearchDelta(store, before, after, { signal } = {}) {
  if (
    before?.storage !== 2 ||
    after?.storage !== 2 ||
    !address(before.body) ||
    !address(after.body) ||
    before.body === after.body ||
    before.relative !== after.relative ||
    before.blockCount !== after.blockCount ||
    !Number.isSafeInteger(after.blockCount) ||
    after.blockCount < 1
  )
    return null;

  let readBytes = 0;
  const read = async (body) => {
    signal?.throwIfAborted();
    const bytes = await store.get(body);
    signal?.throwIfAborted();
    if (!bytes || (readBytes += bytes.length) > MAX_READ_BYTES) return null;
    try {
      return JSON.parse(bytes);
    } catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  };
  const previous = await read(before.body);
  if (previous?.format !== 2) return null;
  const current = await read(after.body);
  if (current?.format !== 2) return null;
  const { root: oldRoot, ...oldHeader } = previous;
  const { root: newRoot, ...newHeader } = current;
  const { relative, n, t, includeInSite, metadataOk, sections } = newHeader;
  if (
    typeof relative !== "string" ||
    relative !== after.relative ||
    !(typeof n === "string" || n === null) ||
    typeof t !== "string" ||
    typeof includeInSite !== "boolean" ||
    typeof metadataOk !== "boolean" ||
    !Array.isArray(sections) ||
    newHeader.count !== after.blockCount ||
    !isDeepStrictEqual(oldHeader, newHeader) ||
    count(oldRoot) !== newHeader.count ||
    count(newRoot) !== newHeader.count
  )
    return null;

  const oldBlocks = [],
    newBlocks = [];
  let nodePairs = 0;
  const row = (a, b) => {
    if (!a || !b) return false;
    const { txt: oldText, ...oldFacts } = a;
    const { txt: newText, ...newFacts } = b;
    const { id, s } = a;
    if (
      typeof id !== "string" ||
      !id ||
      id.includes("\0") ||
      typeof oldText !== "string" ||
      typeof newText !== "string" ||
      !Number.isSafeInteger(s) ||
      s < 0 ||
      s >= sections.length ||
      ["slug", "d", "crumb", "title"].some((key) => Object.hasOwn(oldFacts, key)) ||
      !isDeepStrictEqual(oldFacts, newFacts)
    )
      return false;
    if (oldText !== newText) {
      if (newBlocks.length === MAX_TOUCHED) return false;
      const expand = ({ s: _section, ...block }) => ({ ...block, ...sections[s] });
      oldBlocks.push(expand(a));
      newBlocks.push(expand(b));
    }
    return true;
  };
  const visit = async (a, b) => {
    if (!validRef(a) || !validRef(b) || count(a) !== count(b)) return false;
    if (a === null || a.body === b.body) return true;
    if (++nodePairs > MAX_NODE_PAIRS) return false;
    const oldNode = await read(a.body);
    if (oldNode?.version !== 1) return false;
    const newNode = await read(b.body);
    if (newNode?.version !== 1 || oldNode.kind !== newNode.kind) return false;
    if (oldNode.kind === "search-record-leaf")
      return (
        [oldNode.rows, newNode.rows].every((rows) => Array.isArray(rows) && rows.length === a.count) &&
        a.count <= MAX_LEAF_ROWS &&
        oldNode.rows.every((block, index) => row(block, newNode.rows[index]))
      );
    if (oldNode.kind !== "search-record-node") return false;
    return (
      [oldNode, newNode].every((node) => count(node.left) + count(node.right) + 1 === a.count) &&
      (await visit(oldNode.left, newNode.left)) &&
      row(oldNode.row, newNode.row) &&
      (await visit(oldNode.right, newNode.right))
    );
  };
  if (!(await visit(oldRoot, newRoot)) || !newBlocks.length) return null;

  const header = { relative, n, t, includeInSite, metadataOk };
  const delta = searchBlockDelta(
    { ...header, blocks: oldBlocks },
    { ...header, blocks: newBlocks },
    { maxTouched: MAX_TOUCHED },
  );
  if (!delta.eligible) return null;
  delta.unchanged = after.blockCount - delta.added.length;
  return { from: before.body, to: after.body, header, delta };
}
