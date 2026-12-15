import { canonical } from "../../storage/content-identity.mjs";

export const BODY_TREE_VERSION = 1;
export const BODY_TREE_LEAF_BYTES = 1024 * 1024;
export const BODY_TREE_FANOUT = 32;
const HASH = /^[a-f0-9]{64}$/;

export function isBodyTreeReference(reference) {
  const shape =
    reference?.version === BODY_TREE_VERSION &&
    HASH.test(reference.root) &&
    Number.isSafeInteger(reference.bytes) &&
    reference.bytes >= 0 &&
    Number.isSafeInteger(reference.height) &&
    reference.height >= 0;
  if (!shape) return false;
  let nodes = Math.max(1, Math.ceil(reference.bytes / BODY_TREE_LEAF_BYTES));
  let height = 0;
  while (nodes > 1) {
    nodes = Math.ceil(nodes / BODY_TREE_FANOUT);
    height++;
  }
  return reference.height === height;
}

function checkReference(reference) {
  if (!isBodyTreeReference(reference)) throw Error("invalid document body tree reference");
}

async function storeBranch(store, height, children) {
  const bytes = children.reduce((sum, child) => sum + child.bytes, 0);
  const node = { version: BODY_TREE_VERSION, height, children };
  return { hash: await store.put(canonical(node)), bytes };
}

/** Fixed byte boundaries make the root independent of edit history. */
export async function createBodyTree(store, body) {
  if (!Buffer.isBuffer(body)) throw Error("document body tree requires a Buffer");
  let level = [];
  for (
    let start = 0;
    start < body.length || (start === 0 && body.length === 0);
    start += BODY_TREE_LEAF_BYTES
  ) {
    const leaf = body.subarray(start, Math.min(body.length, start + BODY_TREE_LEAF_BYTES));
    level.push({ hash: await store.put(leaf), bytes: leaf.length });
  }
  let height = 0;
  while (level.length > 1) {
    height++;
    const next = [];
    for (let start = 0; start < level.length; start += BODY_TREE_FANOUT)
      next.push(await storeBranch(store, height, level.slice(start, start + BODY_TREE_FANOUT)));
    level = next;
  }
  return { version: BODY_TREE_VERSION, root: level[0].hash, height, bytes: body.length };
}

async function readBranch(store, hash, height, expectedBytes) {
  const encoded = await store.get(hash);
  if (!encoded) throw Error("missing or corrupt document body branch");
  let node;
  try {
    node = JSON.parse(encoded);
  } catch {
    throw Error("invalid document body branch JSON");
  }
  if (
    node?.version !== BODY_TREE_VERSION ||
    node.height !== height ||
    !Array.isArray(node.children) ||
    node.children.length < 1 ||
    node.children.length > BODY_TREE_FANOUT ||
    node.children.some(
      (child) => !HASH.test(child?.hash) || !Number.isSafeInteger(child.bytes) || child.bytes < 0,
    ) ||
    node.children.reduce((sum, child) => sum + child.bytes, 0) !== expectedBytes
  )
    throw Error("invalid document body branch structure");
  return node.children;
}

/** Rebuild only intersecting leaves and their ancestor path. Length changes
 * require a full deterministic rebuild until the tree supports stable block
 * boundaries independent of byte offsets. */
export async function replaceBodyTreeSameLength(store, reference, { at, before, after }) {
  checkReference(reference);
  if (
    !Number.isSafeInteger(at) ||
    at < 0 ||
    !Buffer.isBuffer(before) ||
    !Buffer.isBuffer(after) ||
    before.length !== after.length ||
    before.length === 0 ||
    at + before.length > reference.bytes
  )
    throw Error("invalid same-length document body edit");
  async function replace(hash, height, bytes, offset) {
    const end = offset + bytes;
    if (end <= at || offset >= at + before.length) return { hash, bytes };
    if (height === 0) {
      const leaf = await store.get(hash);
      if (!leaf || leaf.length !== bytes) throw Error("missing or corrupt document body leaf");
      const start = Math.max(offset, at);
      const stop = Math.min(end, at + before.length);
      const oldPart = before.subarray(start - at, stop - at);
      if (!leaf.subarray(start - offset, stop - offset).equals(oldPart))
        throw Error("document body edit does not match cached leaf");
      const changed = Buffer.from(leaf);
      after.copy(changed, start - offset, start - at, stop - at);
      return { hash: await store.put(changed), bytes };
    }
    const children = await readBranch(store, hash, height, bytes);
    const next = [];
    let childOffset = offset;
    for (const child of children) {
      next.push(await replace(child.hash, height - 1, child.bytes, childOffset));
      childOffset += child.bytes;
    }
    return storeBranch(store, height, next);
  }
  const root = await replace(reference.root, reference.height, reference.bytes, 0);
  return { ...reference, root: root.hash };
}

export async function materializeBodyTree(store, reference) {
  checkReference(reference);
  const leaves = [];
  async function visit(hash, height, bytes) {
    if (height === 0) {
      const leaf = await store.get(hash);
      if (!leaf || leaf.length !== bytes) throw Error("missing or corrupt document body leaf");
      leaves.push(leaf);
      return;
    }
    for (const child of await readBranch(store, hash, height, bytes))
      await visit(child.hash, height - 1, child.bytes);
  }
  await visit(reference.root, reference.height, reference.bytes);
  const body = Buffer.concat(leaves, reference.bytes);
  return body;
}
