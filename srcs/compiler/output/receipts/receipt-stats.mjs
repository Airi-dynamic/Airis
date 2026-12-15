// Legacy receipts used 256 hash shards. Keep their reader, but store new stat
// observations in a compressed radix tree: a page edits its own path subtree,
// rather than copying a share of every other page's observations.
export const STATS_SHARDS = 256;
export const statsShard = (key) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193);
  return (h >>> 0) % STATS_SHARDS;
};
const MAX_ENTRIES = 256;
const MAX_BYTES = 64 * 1024;
const namePattern = /^[a-f0-9]{64}\.json$/u;
const views = new WeakMap();
const persistedNodes = new WeakMap();
const partSizes = new WeakMap();
const valueBytes = new WeakMap();
const own = (part, key) => Object.hasOwn(part, key);
const hex = Array.from({ length: 128 }, (_, i) => i.toString(16).padStart(4, "0"));
// The terminator distinguishes a key from its extensions. Encoding UTF-16
// preserves ordinary JavaScript string order, including lone surrogates.
const encodeKey = (key) => {
  let encoded = "";
  for (let i = 0; i < key.length; i++) {
    const n = key.charCodeAt(i);
    encoded += hex[n] ?? n.toString(16).padStart(4, "0");
  }
  return encoded + "!";
};
const common = (a, b) => {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return a.slice(0, i);
};
const rowBytes = (key, value) => {
  let bytes = valueBytes.get(value);
  if (bytes === undefined) {
    bytes = Buffer.byteLength(JSON.stringify(value));
    valueBytes.set(value, bytes);
  }
  return Buffer.byteLength(JSON.stringify(key)) + bytes + 2;
};

const leaf = (entries, count, bytes, owner) => ({
  kind: "leaf",
  entries,
  count,
  bytes,
  owner,
});
const digitIndex = (digit) => (digit === "!" ? 16 : parseInt(digit, 16));
const branch = (prefix, children, owner) => {
  const routes = [];
  for (const [digit, child] of children) routes[digitIndex(digit)] = child;
  if (owner === null) Object.freeze(routes);
  return {
    kind: "branch",
    prefix,
    children,
    routes,
    owner,
    count: children.reduce((n, [, child]) => n + child.count, 0),
    bytes: children.reduce((n, [, child]) => n + child.bytes, 0),
  };
};
const dirty = (_view, node) => node;
const writable = (view, node) => {
  if (node.owner === view.owner) return node;
  return dirty(
    view,
    node.kind === "leaf"
      ? leaf(Object.assign(Object.create(null), node.entries), node.count, node.bytes, view.owner)
      : {
          ...node,
          children: [...node.children],
          routes: [...node.routes],
          owner: view.owner,
        },
  );
};
// Only actual branch points are represented; a long shared directory prefix
// never becomes a chain of one-child nodes.
function split(view, entries, count, bytes) {
  if (count <= 1 || (count <= MAX_ENTRIES && bytes <= MAX_BYTES))
    return dirty(view, leaf(entries, count, bytes, view.owner));
  const keys = Object.keys(entries);
  let first = keys[0],
    last = first;
  for (const key of keys) {
    if (key < first) first = key;
    if (key > last) last = key;
  }
  const prefix = common(encodeKey(first), encodeKey(last)),
    groups = new Map();
  for (const key of keys) {
    const digit = nibbleAt(key, prefix.length);
    let group = groups.get(digit);
    if (!group) groups.set(digit, (group = { entries: Object.create(null), count: 0, bytes: 0 }));
    group.entries[key] = entries[key];
    group.count++;
    group.bytes += rowBytes(key, entries[key]);
  }
  return dirty(
    view,
    branch(
      prefix,
      [...groups]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([digit, group]) => [digit, split(view, group.entries, group.count, group.bytes)]),
      view.owner,
    ),
  );
}
function getEntry(root, key) {
  let node = root;
  while (node?.kind === "branch") {
    // The final own-key check is exact. An absent key may follow a branch
    // with a different compressed prefix, but can never match its leaf.
    // Existing keys only need the discriminating nibble at each branch.
    const at = node.prefix.length;
    const index = at === key.length * 4 ? 16 : (key.charCodeAt(at >>> 2) >>> ((3 - (at & 3)) * 4)) & 15;
    node = node.routes[index];
  }
  return node && own(node.entries, key) ? node.entries[key] : undefined;
}
function put(view, node, key, encoded, value, removing) {
  if (!node) {
    if (removing) return null;
    const entries = Object.create(null);
    entries[key] = value;
    return dirty(view, leaf(entries, 1, rowBytes(key, value), view.owner));
  }
  if (node.kind === "leaf") {
    const exists = own(node.entries, key);
    if ((removing && !exists) || (!removing && exists && node.entries[key] === value)) return node;
    node = writable(view, node);
    if (exists) node.bytes -= rowBytes(key, node.entries[key]);
    if (removing) {
      delete node.entries[key];
      node.count--;
    } else {
      node.entries[key] = value;
      node.bytes += rowBytes(key, value);
      if (!exists) node.count++;
    }
    if (!node.count) return null;
    return node.count > 1 && (node.count > MAX_ENTRIES || node.bytes > MAX_BYTES)
      ? split(view, node.entries, node.count, node.bytes)
      : node;
  }
  if (!encoded.startsWith(node.prefix)) {
    if (removing) return node;
    const prefix = common(encoded, node.prefix);
    const added = put(view, null, key, encoded, value, false);
    return dirty(
      view,
      branch(
        prefix,
        [
          [node.prefix[prefix.length], node],
          [encoded[prefix.length], added],
        ].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        view.owner,
      ),
    );
  }
  const digit = encoded[node.prefix.length],
    index = node.children.findIndex(([edge]) => edge === digit);
  const before = index < 0 ? null : node.children[index][1];
  // A node owned by this view may change in place; capture its summary first.
  const beforeCount = before?.count ?? 0,
    beforeBytes = before?.bytes ?? 0;
  const after = put(view, before, key, encoded, value, removing);
  if (before === after && beforeCount === (after?.count ?? 0) && beforeBytes === (after?.bytes ?? 0))
    return node;
  node = writable(view, node);
  node.routes[digitIndex(digit)] = after ?? undefined;
  node.count += (after?.count ?? 0) - beforeCount;
  node.bytes += (after?.bytes ?? 0) - beforeBytes;
  if (index >= 0) {
    if (after) node.children[index] = [digit, after];
    else node.children.splice(index, 1);
  } else if (after) {
    node.children.push([digit, after]);
    node.children.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }
  if (!node.children.length) return null;
  if (node.children.length === 1) return node.children[0][1];
  // Merge with hysteresis. Repeated edits around a split boundary do not keep
  // rewriting a full leaf in both directions.
  if (node.count <= MAX_ENTRIES / 2 && node.bytes <= MAX_BYTES / 2) {
    const entries = Object.create(null);
    visitLeaves(node, (part) => Object.assign(entries, part.entries));
    return dirty(view, leaf(entries, node.count, node.bytes, view.owner));
  }
  return node;
}
function visitLeaves(node, visit) {
  if (!node) return;
  if (node.kind === "leaf") visit(node);
  else for (const [, child] of node.children) visitLeaves(child, visit);
}
function seal(view) {
  const freeze = (node) => {
    if (!node || node.owner !== view.owner) return;
    if (node.kind === "leaf") {
      Object.freeze(node.entries);
      partSizes.set(node.entries, node.count);
    } else {
      for (const edge of node.children) {
        freeze(edge[1]);
        Object.freeze(edge);
      }
      Object.freeze(node.children);
      Object.freeze(node.routes);
    }
    Object.freeze(node);
  };
  freeze(view.root);
  // Further mutation, including mutation of the original after fork, must COW.
  view.owner = {};
  return view.root;
}
function fromRoot(root, size = root?.count ?? 0) {
  const view = { root, owner: {}, membershipRevision: 0, size };
  const target = {};
  const entry = (key) => (typeof key === "string" ? getEntry(view.root, key) : undefined);
  const set = (key, value) => {
    if (typeof key !== "string") throw TypeError("stat names must be strings");
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw TypeError("stat entries must be objects");
    const encoded = encodeKey(key),
      previous = getEntry(view.root, key);
    if (previous === value) return true;
    if (previous === undefined) {
      view.size++;
      view.membershipRevision++;
    }
    view.root = put(view, view.root, key, encoded, Object.freeze({ ...value }), false);
    return true;
  };
  const proxy = new Proxy(target, {
    get(_target, key, receiver) {
      return entry(key) ?? Reflect.get(target, key, receiver);
    },
    has(_target, key) {
      return entry(key) !== undefined || Reflect.has(target, key);
    },
    ownKeys() {
      const keys = [];
      visitLeaves(view.root, (node) => keys.push(...Object.keys(node.entries)));
      return keys;
    },
    getOwnPropertyDescriptor(_target, key) {
      const value = entry(key);
      return value === undefined
        ? undefined
        : { value, enumerable: true, writable: true, configurable: true };
    },
    set(_target, key, value) {
      return set(key, value);
    },
    defineProperty(_target, key, descriptor) {
      if (
        !own(descriptor, "value") ||
        descriptor.get ||
        descriptor.set ||
        descriptor.enumerable !== true ||
        descriptor.configurable !== true ||
        descriptor.writable !== true
      )
        throw TypeError("stat entries require ordinary writable descriptors");
      return set(key, descriptor.value);
    },
    deleteProperty(_target, key) {
      if (typeof key === "string" && entry(key) !== undefined) {
        view.root = put(view, view.root, key, encodeKey(key), undefined, true);
        view.size--;
        view.membershipRevision++;
      }
      return true;
    },
    setPrototypeOf() {
      return false;
    },
    preventExtensions() {
      return false;
    },
  });
  views.set(proxy, view);
  return proxy;
}
export const receiptStatsMembershipRevision = (record) => views.get(record)?.membershipRevision;
export const receiptStatsSize = (record) => views.get(record)?.size ?? Object.keys(record).length;
export const receiptStatsParts = (record) => {
  const view = views.get(record);
  if (!view) return null;
  seal(view);
  const parts = [];
  visitLeaves(view.root, (node) => parts.push(node.entries));
  return Object.freeze(parts);
};
// Bulk construction is deliberately separate from mutable insertion. Cold
// publication already has every observation: sort its keys once, then group
// contiguous ranges without repeatedly encoding paths or updating ancestors.
const nibbleAt = (key, index) => {
  if (index === key.length * 4) return "!";
  return ((key.charCodeAt(index >>> 2) >>> ((3 - (index & 3)) * 4)) & 15).toString(16);
};
function bulkRoot(keys, values, offsets, start, end) {
  const count = end - start,
    bytes = offsets[end] - offsets[start];
  if (!count) return null;
  if (count <= 1 || (count <= MAX_ENTRIES && bytes <= MAX_BYTES)) {
    const entries = Object.create(null);
    for (let i = start; i < end; i++) entries[keys[i]] = values[i];
    Object.freeze(entries);
    partSizes.set(entries, count);
    return Object.freeze(leaf(entries, count, bytes, null));
  }
  const prefix = common(encodeKey(keys[start]), encodeKey(keys[end - 1]));
  const children = [];
  for (let from = start; from < end;) {
    const digit = nibbleAt(keys[from], prefix.length);
    let to = from + 1;
    while (to < end && nibbleAt(keys[to], prefix.length) === digit) to++;
    children.push(Object.freeze([digit, bulkRoot(keys, values, offsets, from, to)]));
    from = to;
  }
  Object.freeze(children);
  return Object.freeze(branch(prefix, children, null));
}
/** Build a complete observation snapshot once. Iterable duplicate keys follow
 * ordinary property/Map assignment (last value wins). copyValues:false hands
 * the supplied observations to the immutable snapshot and freezes them. */
export function createReceiptStatsFromEntries(entries = {}, { copyValues = true } = {}) {
  if (!entries || typeof entries !== "object") throw TypeError("invalid stat entries");
  const source =
    entries instanceof Map
      ? entries
      : typeof entries[Symbol.iterator] === "function"
        ? new Map(entries)
        : entries;
  const keys = source instanceof Map ? [...source.keys()] : Object.keys(source);
  if (keys.some((key) => typeof key !== "string")) throw TypeError("stat names must be strings");
  keys.sort();
  const values = new Array(keys.length),
    offsets = new Float64Array(keys.length + 1);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i],
      input = source instanceof Map ? source.get(key) : source[key];
    if (!input || typeof input !== "object" || Array.isArray(input))
      throw TypeError("stat entries must be objects");
    const value = Object.freeze(copyValues ? { ...input } : input);
    values[i] = value;
    offsets[i + 1] = offsets[i] + rowBytes(key, value);
  }
  return fromRoot(bulkRoot(keys, values, offsets, 0, keys.length));
}
/** Import the v1 hash layout once. The next persisted receipt uses radix nodes. */
export function createReceiptStats(parts, size) {
  if (parts === undefined) return fromRoot(null);
  if (!Array.isArray(parts) || parts.length !== STATS_SHARDS) throw Error("invalid stat shard count");
  const entries = new Map();
  for (const [id, part] of parts.entries()) {
    for (const key of Object.keys(part)) {
      if (statsShard(key) !== id) throw Error("invalid stat shard member");
      entries.set(key, part[key]);
    }
  }
  if (size !== undefined && size !== entries.size) throw Error("invalid stat size");
  return createReceiptStatsFromEntries(entries, { copyValues: false });
}
export function forkReceiptStats(record) {
  const view = views.get(record);
  if (view) return fromRoot(seal(view), view.size);
  return createReceiptStatsFromEntries(record ?? {});
}

/** Read authenticated receipt parts. Property access stays synchronous after
 * this bounded hydration, as expected by the existing output transaction. */
export async function readReceiptStats(names, layout, readPart, { concurrency = 64 } = {}) {
  if (!Array.isArray(names) || !Number.isSafeInteger(concurrency) || concurrency < 1)
    throw Error("invalid stat read concurrency");
  if (layout?.version === 1 || layout === undefined) {
    if (
      layout &&
      (layout.shards !== names.length ||
        !Number.isSafeInteger(layout.shards) ||
        layout.shards < 1 ||
        layout.shards > 65536 ||
        (layout.shards & (layout.shards - 1)) !== 0)
    )
      throw Error("invalid stat shard layout");
    const loaded = new Map();
    for (let i = 0; i < names.length; i += concurrency) {
      const settled = await Promise.allSettled(
        names.slice(i, i + concurrency).map(async (name) => {
          if (!namePattern.test(name)) throw Error("invalid stat part name");
          loaded.set(name, await readPart(name));
        }),
      );
      const failed = settled.find((item) => item.status === "rejected");
      if (failed) throw failed.reason;
    }
    const parts = names.map((name) => loaded.get(name));
    if (parts.length === STATS_SHARDS) return createReceiptStats(parts);
    // Older flat partitions were read as an ordinary record, without the
    // fixed 256-shard routing contract. Import that same last-value view.
    return createReceiptStatsFromEntries(
      parts.flatMap((part) => Object.entries(part)),
      { copyValues: false },
    );
  }
  if (
    layout?.version !== 2 ||
    layout.encoding !== "utf16-radix" ||
    layout.maxEntries !== MAX_ENTRIES ||
    layout.maxBytes !== MAX_BYTES ||
    !Number.isSafeInteger(layout.size) ||
    layout.size < 0 ||
    !Array.isArray(names) ||
    !Number.isSafeInteger(concurrency) ||
    concurrency < 1
  )
    throw Error("invalid stat tree layout");
  const declared = new Set(names);
  if (names.some((name) => !namePattern.test(name)) || declared.size !== names.length)
    throw Error("invalid stat part names");
  if (layout.root === null) {
    if (layout.size || names.length) throw Error("invalid empty stat tree");
    return fromRoot(null);
  }
  const queue = [layout.root],
    loaded = new Map(),
    scheduled = new Set(queue);
  for (let start = 0; start < queue.length;) {
    const batch = queue.slice(start, start + concurrency);
    start += batch.length;
    const settled = await Promise.allSettled(
      batch.map(async (name) => {
        if (!declared.has(name)) throw Error("undeclared stat tree node");
        const wire = await readPart(name);
        if (wire?.version !== 2 || !["leaf", "branch"].includes(wire.kind))
          throw Error("invalid stat tree node");
        if (wire.kind === "branch") {
          if (
            typeof wire.prefix !== "string" ||
            !/^[0-9a-f]*$/u.test(wire.prefix) ||
            !Array.isArray(wire.children) ||
            wire.children.length < 2 ||
            wire.children.length > 17
          )
            throw Error("invalid stat branch");
          let last = "";
          for (const child of wire.children) {
            if (
              !Array.isArray(child) ||
              child.length !== 2 ||
              !/^[!0-9a-f]$/u.test(child[0]) ||
              child[0] <= last ||
              !namePattern.test(child[1])
            )
              throw Error("invalid stat branch child");
            last = child[0];
            if (!scheduled.has(child[1])) {
              scheduled.add(child[1]);
              queue.push(child[1]);
            }
          }
        } else if (!wire.entries || typeof wire.entries !== "object" || Array.isArray(wire.entries))
          throw Error("invalid stat leaf");
        loaded.set(name, wire);
      }),
    );
    const failed = settled.find((item) => item.status === "rejected");
    if (failed) throw failed.reason;
  }
  if (loaded.size !== declared.size) throw Error("unreachable stat tree part");
  const built = new Map(),
    active = new Set();
  function restore(name, expectedPrefix = "") {
    if (active.has(name)) throw Error("cyclic stat tree");
    const wire = loaded.get(name);
    if (!wire) throw Error("missing stat tree node");
    if (built.has(name)) throw Error("repeated stat subtree");
    active.add(name);
    let node;
    if (wire.kind === "leaf") {
      const keys = Object.keys(wire.entries);
      if (!keys.length) throw Error("empty stat leaf");
      let bytes = 0;
      for (const key of keys) {
        const value = wire.entries[key];
        if (
          !encodeKey(key).startsWith(expectedPrefix) ||
          !value ||
          typeof value !== "object" ||
          Array.isArray(value)
        )
          throw Error("invalid stat leaf member");
        Object.freeze(value);
        bytes += rowBytes(key, value);
      }
      if (keys.length > 1 && (keys.length > MAX_ENTRIES || bytes > MAX_BYTES))
        throw Error("oversized stat leaf");
      Object.freeze(wire.entries);
      partSizes.set(wire.entries, keys.length);
      node = leaf(wire.entries, keys.length, bytes, null);
    } else {
      if (!wire.prefix.startsWith(expectedPrefix)) throw Error("invalid stat branch prefix");
      const children = wire.children.map(([digit, child]) =>
        Object.freeze([digit, restore(child, wire.prefix + digit)]),
      );
      Object.freeze(children);
      node = branch(wire.prefix, children, null);
    }
    Object.freeze(node);
    active.delete(name);
    built.set(name, node);
    const subtreeNames = [name];
    if (node.kind === "branch")
      for (const [, child] of node.children) subtreeNames.push(...persistedNodes.get(child).names);
    persistedNodes.set(node, {
      name,
      wire,
      names: Object.freeze(subtreeNames),
    });
    return node;
  }
  const root = restore(layout.root);
  if (root.count !== layout.size) throw Error("invalid stat tree size");
  return fromRoot(root);
}

/** Persist only changed leaves/ancestors. statsParts remains the complete
 * reachable name set, so the existing receipt mirror and GC protect children
 * without needing to understand the private observation tree. A reuseParts
 * set is scoped to the destination receipt, never merely to an in-memory node.
 */
export async function writeReceiptStats(
  record,
  writePart,
  { reuseParts, forceParts = false, concurrency = 64 } = {},
) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw Error("invalid stat write concurrency");
  if (!views.has(record)) record = forkReceiptStats(record);
  const view = views.get(record),
    root = seal(view),
    size = view.size;
  let running = 0,
    failure;
  const waiting = [];
  const write = async (wire, name) => {
    if (running >= concurrency) await new Promise((resolve) => waiting.push(resolve));
    running++;
    try {
      if (failure) throw failure;
      const result = await writePart(wire, name);
      if (!namePattern.test(result)) throw Error("invalid persisted stat part name");
      return result;
    } catch (error) {
      failure ??= error;
      throw error;
    } finally {
      running--;
      waiting.shift()?.();
    }
  };
  async function persist(node) {
    const known = persistedNodes.get(node);
    if (known && !forceParts && reuseParts?.has(known.name)) return known;
    let wire, children;
    if (node.kind === "leaf") {
      if (known) wire = known.wire;
      else {
        const entries = Object.create(null);
        for (const key of Object.keys(node.entries).sort()) entries[key] = node.entries[key];
        wire = { version: 2, kind: "leaf", entries };
      }
    } else {
      const settled = await Promise.allSettled(node.children.map(([, child]) => persist(child)));
      const rejected = settled.find((item) => item.status === "rejected");
      if (rejected) throw rejected.reason;
      children = settled.map((item) => item.value);
      wire = known?.wire ?? {
        version: 2,
        kind: "branch",
        prefix: node.prefix,
        children: node.children.map(([digit], i) => [digit, children[i].name]),
      };
    }
    const name = await write(wire, known?.name);
    const names = [name];
    if (children) for (const child of children) names.push(...child.names);
    const result = { name, wire, names: Object.freeze(names) };
    persistedNodes.set(node, result);
    return result;
  }
  const result = root ? await persist(root) : null;
  return {
    statsParts: result ? [...result.names] : [],
    statsLayout: {
      version: 2,
      encoding: "utf16-radix",
      maxEntries: MAX_ENTRIES,
      maxBytes: MAX_BYTES,
      root: result?.name ?? null,
      size,
    },
  };
}
