/** Local identities belong to a reusable Web unit. Concrete DOM IDs are
 * assigned only when that unit is placed in a document's lowering scope. */
export interface LocalWebIdentity {
  readonly namespace: string;
  readonly prefix: string;
  readonly ordinal: number;
  /** Prefix relative to an earlier local identity, not a concrete document ID. */
  readonly parent?: number;
  /** Derived name consumes no sequence number (for example a figure's marker). */
  readonly exact?: true;
  /** Another name for the same allocated sequence (for example paired markers). */
  readonly sequence?: number;
}
export interface LocalWebBinding {
  readonly property: string;
  readonly identity: LocalWebIdentity;
}
interface WebNode {
  type?: string;
  properties?: Record<string, unknown>;
  children?: WebNode[];
  data?: { localWebReferences?: LocalWebBinding[] };
}
const references = new WeakSet<object>();
const safeName = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z][A-Za-z0-9_.-]*$/u.test(value);
const safeSuffix = (value: unknown): value is string =>
  typeof value === "string" && /^[-.][A-Za-z0-9_.-]+$/u.test(value);
const identity = (value: unknown): value is LocalWebIdentity => {
  if (!value || typeof value !== "object") return false;
  const record = value as LocalWebIdentity;
  return (
    Object.keys(value).every((key) =>
      ["namespace", "prefix", "ordinal", "parent", "exact", "sequence"].includes(key),
    ) &&
    safeName(record.namespace) &&
    Number.isSafeInteger(record.ordinal) &&
    record.ordinal >= 0 &&
    (record.sequence === undefined ||
      (record.parent === undefined &&
        record.exact === undefined &&
        Number.isSafeInteger(record.sequence) &&
        record.sequence >= 0 &&
        record.sequence < record.ordinal)) &&
    (record.parent === undefined
      ? safeName(record.prefix) && record.exact === undefined
      : Number.isSafeInteger(record.parent) &&
        record.parent >= 0 &&
        record.parent < record.ordinal &&
        safeSuffix(record.prefix) &&
        (record.exact === undefined || record.exact === true))
  );
};
export interface LocalWebAllocator {
  (namespace: string, prefix: string, parent?: LocalWebIdentity): LocalWebIdentity;
  derive(parent: LocalWebIdentity, suffix: string): LocalWebIdentity;
  peer(original: LocalWebIdentity, prefix: string): LocalWebIdentity;
}
export function createLocalWebIdentities(): LocalWebAllocator {
  let ordinal = 0;
  const owned = new WeakSet<object>();
  const make = (
    namespace: string,
    prefix: string,
    parent?: LocalWebIdentity,
    exact?: true,
    sequence?: number,
  ) => {
    if (!safeName(namespace) || (parent ? !owned.has(parent) || !safeSuffix(prefix) : !safeName(prefix)))
      throw Error("invalid local Web identity");
    const value: LocalWebIdentity = Object.freeze({
      namespace,
      prefix,
      ordinal: ordinal++,
      ...(parent ? { parent: parent.ordinal } : {}),
      ...(exact ? { exact } : {}),
      ...(sequence !== undefined ? { sequence } : {}),
    });
    references.add(value);
    owned.add(value);
    return value;
  };
  const allocate: LocalWebAllocator = (namespace, prefix, parent) => make(namespace, prefix, parent);
  allocate.derive = (parent, suffix) => make(parent.namespace, suffix, parent, true);
  allocate.peer = (original, prefix) => {
    if (!owned.has(original) || original.parent !== undefined || original.sequence !== undefined)
      throw Error("shared Web sequence requires an owned root allocation");
    return make(original.namespace, prefix, undefined, undefined, original.ordinal);
  };
  return allocate;
}
export function isLocalWebIdentity(value: unknown): value is LocalWebIdentity {
  return value !== null && typeof value === "object" && references.has(value);
}
export function localWebToken(value: LocalWebIdentity): string {
  return "airi-local-" + value.ordinal;
}
const idProperties = new Set([
  "id",
  "htmlFor",
  "form",
  "list",
  "headers",
  "ariaActiveDescendant",
  "ariaControls",
  "ariaDescribedBy",
  "ariaDetails",
  "ariaErrorMessage",
  "ariaFlowTo",
  "ariaLabelledBy",
  "ariaOwns",
]);
interface Binding {
  node: WebNode;
  property: string;
}
interface Entry {
  identity: LocalWebIdentity;
  definitions: number;
  bindings: Binding[];
}
function fail(message: string): never {
  throw Object.assign(Error(message), { code: "INVALID_WEB_IDENTITY" });
}
function inspect(root: WebNode): Entry[] {
  const identities = new Map<number, Entry>(),
    seen = new WeakSet<object>();
  const visit = (node: WebNode) => {
    if (!node || typeof node !== "object" || seen.has(node)) fail("invalid Web identity graph");
    seen.add(node);
    const properties = new Set<string>();
    if (node.data !== undefined) {
      if (
        !node.data ||
        Object.keys(node.data).length !== 1 ||
        !Array.isArray(node.data.localWebReferences) ||
        !node.data.localWebReferences.length
      )
        fail("invalid local Web metadata");
      for (const binding of node.data.localWebReferences) {
        if (
          !binding ||
          Object.keys(binding).length !== 2 ||
          !idProperties.has(binding.property) ||
          properties.has(binding.property) ||
          !identity(binding.identity)
        )
          fail("invalid local Web binding");
        properties.add(binding.property);
        const ref = binding.identity,
          actual = node.properties?.[binding.property],
          token = localWebToken(ref);
        if (!(actual === token || (Array.isArray(actual) && actual.length === 1 && actual[0] === token)))
          fail("local Web binding disagrees with its attribute");
        let entry = identities.get(ref.ordinal);
        if (!entry) {
          entry = { identity: { ...ref }, definitions: 0, bindings: [] };
          identities.set(ref.ordinal, entry);
        } else if (
          entry.identity.namespace !== ref.namespace ||
          entry.identity.prefix !== ref.prefix ||
          entry.identity.parent !== ref.parent ||
          entry.identity.exact !== ref.exact ||
          entry.identity.sequence !== ref.sequence
        )
          fail("conflicting local Web identities");
        if (binding.property === "id") entry.definitions++;
        entry.bindings.push({ node, property: binding.property });
      }
    }
    if (node.properties && Object.hasOwn(node.properties, "id") && !properties.has("id"))
      fail("a reusable Web unit cannot own an unscoped DOM id");
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);
  const entries = [...identities.values()].sort((a, b) => a.identity.ordinal - b.identity.ordinal);
  for (const entry of entries) {
    if (entry.definitions !== 1) fail("local Web reference needs exactly one definition");
    if (entry.identity.parent !== undefined && !identities.has(entry.identity.parent))
      fail("local Web identity parent is absent");
    if (entry.identity.sequence !== undefined) {
      const original = identities.get(entry.identity.sequence)?.identity;
      if (
        !original ||
        original.parent !== undefined ||
        original.sequence !== undefined ||
        original.namespace !== entry.identity.namespace
      )
        fail("invalid shared Web sequence");
    }
  }
  return entries;
}
export function validateWebIdentities(value: unknown): boolean {
  try {
    inspect(value as WebNode);
    return true;
  } catch {
    return false;
  }
}
/** Mutates only the invocation-owned decoded HAST, never the shared wire value.
 * Validate and allocate all names before changing any attribute. */
export function instantiateWebIdentities<T>(
  tree: T,
  allocate: (namespace: string, prefix: string) => string,
): T {
  const entries = inspect(tree as WebNode),
    names = new Set<string>();
  const assigned = new Map<number, string>();
  const identities = new Map(entries.map((entry) => [entry.identity.ordinal, entry.identity]));
  const resolved = entries.map((entry) => {
    const ref = entry.identity,
      prefix = ref.parent === undefined ? ref.prefix : assigned.get(ref.parent)! + ref.prefix;
    let id: string;
    if (ref.sequence !== undefined) {
      const original = identities.get(ref.sequence)!;
      const name = assigned.get(ref.sequence)!;
      // The existing document allocator uses prefix + "-" + sequence. Check
      // that contract before deriving a peer; never rewrite arbitrary HTML.
      if (!name.startsWith(original.prefix + "-")) fail("shared Web sequence allocator changed its prefix");
      id = ref.prefix + name.slice(original.prefix.length);
    } else id = ref.exact ? prefix : allocate(ref.namespace, prefix);
    if (!safeName(id) || names.has(id)) fail("invalid or repeated document Web identity");
    names.add(id);
    assigned.set(ref.ordinal, id);
    return { entry, id };
  });
  for (const { entry, id } of resolved)
    for (const { node, property } of entry.bindings) {
      node.properties![property] = Array.isArray(node.properties![property]) ? [id] : id;
      delete node.data;
    }
  return tree;
}
