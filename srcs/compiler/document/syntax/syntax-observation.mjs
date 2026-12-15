import { SKIP, EXIT } from "unist-util-visit";
export { SKIP };

// Authority is process-local. JSON/worker snapshots and serialized flags never
// certify an immutable payload or an untouched mutable view.
const payloads = new WeakSet(),
  views = new WeakMap(),
  summaries = new WeakMap();
export function rememberSyntaxPayload(node) {
  payloads.add(node);
}
export function rememberSyntaxView(view, origin) {
  if (payloads.has(origin)) views.set(view, { origin, descriptors: Object.getOwnPropertyDescriptors(view) });
}
/** No getter is invoked. Once descendants/data were materialized or replaced,
 * callers must inspect the mutable tree normally. Positions are not semantic. */
export function immutableSyntaxOrigin(view) {
  const entry = views.get(view);
  if (!entry) return null;
  const keys = Object.keys(view).filter((key) => key !== "position");
  const original = Object.keys(entry.origin).filter((key) => key !== "position");
  if (keys.length !== original.length) return null;
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(view, key),
      before = entry.descriptors[key];
    if (!before) return null;
    if (
      before.get
        ? descriptor.get !== before.get
        : !Object.hasOwn(descriptor, "value") || descriptor.value !== entry.origin[key]
    )
      return null;
  }
  return entry.origin;
}
/** Immutable parser payloads can contribute structural facts to the order tree. */
function payloadKinds(node) {
  let cached = summaries.get(node);
  if (!cached) {
    cached = new Set();
    const pending = [node];
    while (pending.length) {
      const child = pending.pop();
      if (child.type) cached.add(child.type);
      if (child.children) pending.push(...child.children);
    }
    summaries.set(node, cached);
  }
  return cached;
}
export function syntaxPayloadKinds(node) {
  return payloads.has(node) ? Object.freeze([...payloadKinds(node)]) : null;
}
export function syntaxMayContain(node, types) {
  if (types.includes(node.type)) return true;
  const origin = immutableSyntaxOrigin(node);
  if (!origin) return true;
  const cached = payloadKinds(origin);
  return types.some((type) => cached.has(type));
}
/** Same visitor and mutation contract, with proof-backed pruning only. */
export function visitSyntaxNodes(tree, types, callback) {
  if (typeof types === "string") types = [types];
  // unist-util-visit reads node.children before testing SKIP. A lazy lease
  // requires that the proof run first, before even invoking that getter.
  const walk = (node, index, parent) => {
    if (!syntaxMayContain(node, types)) return [];
    const value = types.includes(node.type) ? callback(node, index, parent) : undefined;
    const result = Array.isArray(value) ? value : typeof value === "number" ? [undefined, value] : [value];
    if (result[0] === EXIT) return result;
    if (result[0] !== SKIP && node.children)
      for (let next = 0; next < node.children.length;) {
        const child = walk(node.children[next], next, node);
        if (child[0] === EXIT) return child;
        next = typeof child[1] === "number" ? child[1] : next + 1;
      }
    return result;
  };
  return walk(tree, undefined, undefined);
}
