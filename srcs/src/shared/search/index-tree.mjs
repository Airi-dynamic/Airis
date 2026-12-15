import { canonical, portableIndexCodec } from "./index-codec.mjs";

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const hashPattern = /^[a-f0-9]{64}$/;
// Fixed-width UTF-16 digits preserve JavaScript string order, including lone
// surrogates. The terminator precedes every digit and distinguishes prefixes.
const common = (a, b) => {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return a.slice(0, i);
};
const descriptorEqual = (a, b) =>
  Object.keys(b).length === 5 &&
  a.ref === b.ref &&
  a.count === b.count &&
  a.bytes === b.bytes &&
  a.first === b.first &&
  a.last === b.last;

// A subtree owns its complete execution budget. Split that budget between
// children rather than reserving semaphore slots while awaiting descendants.
// Even a two-way UTF-16 root can therefore expose the full budget deeper down.
async function mapBudget(items, budget, visit) {
  const result = new Array(items.length);
  if (!items.length) return result;
  if (budget === 1) {
    for (let i = 0; i < items.length; i++) result[i] = await visit(items[i], 1, i);
  } else if (items.length <= budget) {
    const share = Math.floor(budget / items.length),
      extra = budget % items.length;
    const settled = await Promise.allSettled(
      items.map(async (item, i) => {
        result[i] = await visit(item, share + (i < extra ? 1 : 0), i);
      }),
    );
    const failure = settled.find((item) => item.status === "rejected");
    if (failure) throw failure.reason;
  } else {
    let next = 0,
      stopped = false;
    const failures = [];
    const settled = await Promise.allSettled(
      Array.from({ length: budget }, async () => {
        while (!stopped && next < items.length) {
          const i = next++;
          try {
            result[i] = await visit(items[i], 1, i);
          } catch (reason) {
            stopped = true;
            failures.push({ i, reason });
          }
        }
      }),
    );
    // Drain every started subtree before the caller can close its store or
    // remove a failed stage. Completion timing does not choose the error.
    if (failures.length) throw failures.sort((a, b) => a.i - b.i)[0].reason;
    const failure = settled.find((item) => item.status === "rejected");
    if (failure) throw failure.reason;
  }
  return result;
}
const compareOrder = (a, b) => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
};

const preparedValues = new WeakMap();
/** Producer-owned immutable value receipt. Captures JSON once and releases the
 * larger object graph before a batched tree rewrite; receipts cannot be forged
 * by passing a lookalike object or mutated after creation. */
export function prepareIndexValue(value, codec = portableIndexCodec) {
  // An explicit producer codec may capture its own closed value schema. The
  // receipt still owns those exact bytes; ordinary apply remains generic.
  const raw = typeof codec.canonical === "function" ? codec.canonical(value) : canonical(value);
  if (raw === undefined) throw Error("index value must be JSON serializable");
  const receipt = Object.freeze({});
  preparedValues.set(receipt, { size: codec.byteLength(raw), raw });
  return receipt;
}

// Nodes have a closed schema. Construct canonical field order once instead of
// sorting the same five row fields for every posting on every ancestor rewrite.
function encodeNode(node, layout) {
  const value =
    node.kind === "leaf"
      ? {
          kind: node.kind,
          layout,
          rows: node.rows.map((row) =>
            row.inline === undefined
              ? {
                  key: row.key,
                  size: row.size,
                  value: row.value,
                }
              : { inline: row.inline, key: row.key },
          ),
          v: 2,
        }
      : {
          children: node.children.map((child) => ({
            bytes: child.bytes,
            count: child.count,
            first: child.first,
            last: child.last,
            ref: child.ref,
          })),
          kind: node.kind,
          layout,
          prefix: node.prefix,
          v: 2,
        };
  return { value, raw: JSON.stringify(value) };
}

/** Immutable, canonical compressed radix tree for search records/terms.
 *
 * A leaf's byte budget is the exact size of [[key,value], ...], not a row-count
 * proxy. Big individual values remain one leaf; a wire pack writer can split
 * their byte stream. Shape is determined only by the final key/value set and
 * fixed layout limits, never insertion order or runtime resource policy.
 *
 * Batches coalesce edits before traversing. Unaffected children retain their
 * descriptors without reading their nodes or values. Splits/merges are local;
 * delta receipts let a consumer update pack manifests without walking the tree.
 */
export class IndexTreeOperation {
  constructor(
    store,
    { maxEntries = 256, maxBytes = 128 * 1024, inlineBytes = Math.min(128, maxBytes) } = {},
    codec = portableIndexCodec,
    { concurrency = 1 } = {},
  ) {
    if (
      !Number.isSafeInteger(maxEntries) ||
      maxEntries < 2 ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 32 ||
      !Number.isSafeInteger(inlineBytes) ||
      inlineBytes < 0 ||
      inlineBytes > maxBytes
    )
      throw Error("invalid index tree limits");
    if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw Error("invalid index tree concurrency");
    this.concurrency = concurrency;
    this.store = store;
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.inlineBytes = inlineBytes;
    this.codec = codec;
    this.layout = codec.keyOf("index-tree/v2", maxEntries, maxBytes, inlineBytes);
  }

  begin(root) {
    if (root && root.layout !== this.layout) throw Error("incompatible index tree layout");
    this.nodes = new Map();
    this.summaries = new Map();
    this.encoded = new Map();
    this.rowSizes = new WeakMap();
    this.values = new Map();
    this.inlineValues = new Map();
    this.valueWrites = new Map();
    this.added = new Map();
    this.removed = new Map();
    this.addedOrder = new Map();
    this.removedOrder = new Map();
    this.stats = {
      nodesRead: 0,
      nodesProduced: 0,
      valuesRead: 0,
      valuesProduced: 0,
      valueObjectsProduced: 0,
      inlineValuesRead: 0,
      keyCodeUnitsEncoded: 0,
      valuesSerialized: 0,
      valuesPreencoded: 0,
      inlineValuesVerified: 0,
      lookupRowComparisons: 0,
      rangeRowChecks: 0,
    };
  }

  fits(count, bytes) {
    return count <= 1 || (count <= this.maxEntries && bytes + 1 <= this.maxBytes);
  }

  encodeKey(key) {
    if (typeof key !== "string") throw Error("invalid index key");
    if (!this.encoded.has(key)) {
      this.encoded.set(key, this.codec.encodeKey(key));
      this.stats.keyCodeUnitsEncoded += key.length;
    }
    return this.encoded.get(key);
  }

  encodeKeyDigit(key, index) {
    if (typeof key !== "string") throw Error("invalid index key");
    // A derived codec may spread a base and then replace encodeKey. Its
    // inherited digit reader is valid only for the exact bound encoder.
    return typeof this.codec.encodeKeyDigit === "function" &&
      this.codec.encodeKeyDigitFor === this.codec.encodeKey
      ? this.codec.encodeKeyDigit(key, index)
      : this.encodeKey(key)[index];
  }

  rowUnits(row) {
    if (!this.rowSizes.has(row))
      this.rowSizes.set(row, this.codec.byteLength(JSON.stringify(row.key)) + row.size + 4);
    return this.rowSizes.get(row);
  }

  describe(node, ref) {
    const items = node.kind === "leaf" ? node.rows : node.children;
    return {
      ref,
      count: node.kind === "leaf" ? items.length : items.reduce((n, item) => n + item.count, 0),
      bytes: items.reduce((n, item) => n + (node.kind === "leaf" ? this.rowUnits(item) : item.bytes), 0),
      first: node.kind === "leaf" ? items[0].key : items[0].first,
      last: node.kind === "leaf" ? items.at(-1).key : items.at(-1).last,
    };
  }

  async load(desc) {
    if (!desc || !hashPattern.test(desc.ref)) throw Error("invalid index tree reference");
    let pending = this.nodes.get(desc.ref);
    if (!pending) {
      pending = (async () => {
        const bytes = await this.store.get(desc.ref);
        if (!bytes) throw Error(`missing/corrupt index tree node: ${desc.ref}`);
        this.stats.nodesRead++;
        const node = JSON.parse(this.codec.decode(bytes));
        if (node.v !== 2 || node.layout !== this.layout || !["leaf", "branch"].includes(node.kind))
          throw Error("invalid index tree node");
        if (node.kind === "leaf") {
          if (!Array.isArray(node.rows) || !node.rows.length) throw Error("empty index leaf");
          node.rows = node.rows.map((row, i, rows) => {
            if (typeof row?.key !== "string" || (i && compare(rows[i - 1].key, row.key) >= 0))
              throw Error("invalid index leaf row");
            if (Object.hasOwn(row, "inline")) {
              // The verified containing CAS object authenticates these bytes.
              // Repeating its SHA256 and byte size in every tiny row is not an
              // independent integrity boundary, and inflated large term tables.
              if (typeof row.inline !== "string" || Object.keys(row).length !== 2)
                throw Error("invalid inline index value");
              if (!this.inlineValues.has(row.inline)) {
                const size = this.codec.byteLength(row.inline);
                if (!size || size > this.inlineBytes) throw Error("invalid inline index value size");
                this.inlineValues.set(row.inline, { size, value: "~" + row.inline });
                this.stats.inlineValuesVerified++;
              }
              return { ...row, ...this.inlineValues.get(row.inline) };
            }
            if (
              Object.keys(row).length !== 3 ||
              !hashPattern.test(row.value) ||
              !Number.isSafeInteger(row.size) ||
              row.size <= this.inlineBytes
            )
              throw Error("invalid index leaf row");
            return row;
          });
          const summary = this.describe(node, desc.ref);
          if (!this.fits(summary.count, summary.bytes)) throw Error("noncanonical index leaf");
        } else {
          if (!Array.isArray(node.children) || node.children.length < 2 || typeof node.prefix !== "string")
            throw Error("invalid index branch");
          const expected = common(
            this.encodeKey(node.children[0].first),
            this.encodeKey(node.children.at(-1).last),
          );
          if (node.prefix !== expected) throw Error("noncanonical index prefix");
          for (const [i, child] of node.children.entries()) {
            const first = this.encodeKey(child.first),
              last = this.encodeKey(child.last);
            if (
              !hashPattern.test(child.ref) ||
              !Number.isSafeInteger(child.count) ||
              child.count < 1 ||
              !Number.isSafeInteger(child.bytes) ||
              child.bytes < 1 ||
              first > last ||
              !first.startsWith(node.prefix) ||
              !last.startsWith(node.prefix) ||
              first[node.prefix.length] !== last[node.prefix.length] ||
              (i &&
                this.encodeKey(node.children[i - 1].last)[node.prefix.length] >= first[node.prefix.length])
            )
              throw Error("invalid index child range");
          }
          const summary = this.describe(node, desc.ref);
          if (this.fits(summary.count, summary.bytes)) throw Error("noncanonical index branch size");
        }
        this.summaries.set(desc.ref, this.describe(node, desc.ref));
        return node;
      })();
      this.nodes.set(desc.ref, pending);
    }
    const node = await pending;
    const { layout: _layout, ...summary } = desc;
    if (!descriptorEqual(this.summaries.get(desc.ref), summary)) throw Error("index node summary mismatch");
    return node;
  }

  record(map, orders, ref, descriptor, order) {
    map.set(ref, descriptor);
    if (this.concurrency > 1 && (!orders.has(ref) || compareOrder(order, orders.get(ref)) < 0))
      orders.set(ref, order);
  }

  delta(map, other, orders) {
    const entries = [...map.values()].filter((leaf) => !other.has(leaf.ref));
    // Completion order cannot change the public DFS delta receipt. Default
    // serial consumers retain their existing insertion order and cost.
    if (this.concurrency > 1) entries.sort((a, b) => compareOrder(orders.get(a.ref), orders.get(b.ref)));
    return entries;
  }

  async save(node, order) {
    const { value, raw } = encodeNode(node, this.layout),
      ref = await this.store.put(raw);
    // Retain expanded runtime rows; the wire deliberately omits derived fields.
    const loaded = node.kind === "leaf" ? { ...value, rows: node.rows } : value;
    if (!this.nodes.has(ref)) {
      this.stats.nodesProduced++;
      this.nodes.set(ref, Promise.resolve(loaded));
    }
    const desc = this.describe(loaded, ref);
    this.summaries.set(ref, desc);
    if (node.kind === "leaf") this.record(this.added, this.addedOrder, ref, desc, order);
    return desc;
  }

  async persist(row) {
    if (!row.raw) return row;
    if (!this.values.has(row.value)) {
      if (row.size <= this.inlineBytes) {
        // No asynchronous boundary: repeated inline values already observe
        // this receipt and need neither a pending promise nor another write.
        this.values.set(row.value, row.raw);
        this.stats.valuesProduced++;
      } else {
        let pending = this.valueWrites.get(row.value);
        if (!pending) {
          pending = (async () => {
            if ((await this.store.put(row.raw)) !== row.value) throw Error("index value digest mismatch");
            this.values.set(row.value, row.raw);
            this.stats.valueObjectsProduced++;
            this.stats.valuesProduced++;
          })();
          this.valueWrites.set(row.value, pending);
        }
        try {
          await pending;
        } finally {
          this.valueWrites.delete(row.value);
        }
      }
    }
    const saved = {
      key: row.key,
      value: row.value,
      size: row.size,
      ...(row.size <= this.inlineBytes ? { inline: row.raw } : {}),
    };
    // Persistence changes the value representation, not key/size accounting.
    // build already computed these units before deciding the leaf boundary.
    const units = this.rowSizes.get(row);
    if (units !== undefined) this.rowSizes.set(saved, units);
    return saved;
  }

  async build(rows, budget = this.concurrency, order = []) {
    // Break recursive call stacks even for adversarial prefix chains.
    await Promise.resolve();
    if (!rows.length) return null;
    const bytes = rows.reduce((n, row) => n + this.rowUnits(row), 0);
    if (this.fits(rows.length, bytes)) {
      const saved = [];
      for (const row of rows) saved.push(await this.persist(row));
      return this.save({ kind: "leaf", rows: saved }, order);
    }
    const prefix = common(this.encodeKey(rows[0].key), this.encodeKey(rows.at(-1).key));
    const groups = new Map();
    for (const row of rows) {
      const digit = this.encodeKeyDigit(row.key, prefix.length);
      if (!groups.has(digit)) groups.set(digit, []);
      groups.get(digit).push(row);
    }
    const children = await mapBudget([...groups.values()], budget, (group, childBudget, i) =>
      this.build(group, childBudget, this.concurrency > 1 ? [...order, i] : order),
    );
    return this.save({ kind: "branch", prefix, children }, order);
  }

  async flatten(desc, removed = false, order = []) {
    const rows = [],
      pending = [desc];
    let leafAt = 0;
    while (pending.length) {
      const current = pending.pop(),
        node = await this.load(current);
      if (node.kind === "leaf") {
        if (removed)
          this.record(
            this.removed,
            this.removedOrder,
            current.ref,
            current,
            this.concurrency > 1 ? [...order, leafAt++] : order,
          );
        for (const row of node.rows) rows.push(row);
      } else for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]);
    }
    return rows;
  }

  async branch(children, budget, order) {
    children = children.filter(Boolean).sort((a, b) => compare(a.first, b.first));
    if (!children.length) return null;
    if (children.length === 1) return children[0];
    const count = children.reduce((n, child) => n + child.count, 0);
    const bytes = children.reduce((n, child) => n + child.bytes, 0);
    if (this.fits(count, bytes)) {
      const rows = [];
      for (let i = 0; i < children.length; i++)
        rows.push(
          ...(await this.flatten(children[i], true, this.concurrency > 1 ? [...order, 0, i] : order)),
        );
      return this.build(rows, budget, this.concurrency > 1 ? [...order, 1] : order);
    }
    const prefix = common(this.encodeKey(children[0].first), this.encodeKey(children.at(-1).last));
    return this.save({ kind: "branch", prefix, children }, order);
  }

  async mutate(desc, edits, budget = this.concurrency, order = []) {
    await Promise.resolve();
    if (!edits.length) return desc;
    if (!desc)
      return this.build(
        edits.filter((row) => row.value !== null),
        budget,
        order,
      );
    const node = await this.load(desc);
    if (node.kind === "leaf") {
      const rows = new Map(node.rows.map((row) => [row.key, row]));
      let changed = false;
      for (const row of edits) {
        if (row.value === null) changed = rows.delete(row.key) || changed;
        else if (rows.get(row.key)?.value !== row.value) {
          rows.set(row.key, row);
          changed = true;
        }
      }
      if (!changed) return desc;
      this.record(
        this.removed,
        this.removedOrder,
        desc.ref,
        desc,
        this.concurrency > 1 ? [...order, 0] : order,
      );
      return this.build(
        [...rows.values()].sort((a, b) => compare(a.key, b.key)),
        budget,
        this.concurrency > 1 ? [...order, 1] : order,
      );
    }
    // Deleting an absent key cannot expand the root or inspect a new subtree.
    edits = edits.filter((row) => row.value !== null || (row.key >= desc.first && row.key <= desc.last));
    if (!edits.length) return desc;
    const first = compare(desc.first, edits[0].key) < 0 ? desc.first : edits[0].key;
    const last = compare(desc.last, edits.at(-1).key) > 0 ? desc.last : edits.at(-1).key;
    const prefix = common(this.encodeKey(first), this.encodeKey(last));
    const children = prefix === node.prefix ? node.children : [desc];
    const groups = new Map();
    for (const child of children)
      groups.set(this.encodeKeyDigit(child.first, prefix.length), { child, edits: [] });
    for (const row of edits) {
      const digit = this.encodeKeyDigit(row.key, prefix.length);
      if (!groups.has(digit)) groups.set(digit, { child: null, edits: [] });
      groups.get(digit).edits.push(row);
    }
    const grouped = [...groups.values()],
      result = grouped.map((group) => group.child);
    // Untouched descriptors need no task and must not consume the budget of
    // the few changed subtrees in an otherwise wide branch.
    const active = grouped.map((group, i) => ({ ...group, i })).filter((group) => group.edits.length);
    await mapBudget(active, budget, async (group, childBudget) => {
      result[group.i] = await this.mutate(
        group.child,
        group.edits,
        childBudget,
        this.concurrency > 1 ? [...order, group.i] : order,
      );
    });
    if (
      prefix === node.prefix &&
      result.length === children.length &&
      result.every((child, i) => child?.ref === children[i].ref)
    )
      return desc;
    return this.branch(result, budget, this.concurrency > 1 ? [...order, grouped.length] : order);
  }

  /** Edits are [key, value] pairs, or [key] deletions. Last edit per key wins. */
  async apply(root, mutations) {
    root = root && { ...root };
    this.begin(root);
    const edits = new Map(),
      final = new Map();
    for (const entry of mutations) {
      const [key] = entry;
      if (typeof key !== "string" || ![1, 2].includes(entry.length)) throw Error("invalid index edit");
      final.set(key, entry);
    }
    // Capture the effective value snapshot before the first asynchronous read.
    // Superseded edits need neither serialization nor CAS objects.
    const primitives = new Map(),
      preparedEncoded = new WeakMap();
    for (const [key, entry] of final) {
      if (entry.length === 1) edits.set(key, { key, value: null });
      else {
        const input = entry[1],
          primitive = input === null || ["string", "number", "boolean"].includes(typeof input);
        const prepared = !primitive && preparedValues.get(input);
        if (prepared && !preparedEncoded.has(input)) preparedEncoded.set(input, { ...prepared });
        let encoded = prepared ? preparedEncoded.get(input) : primitive ? primitives.get(input) : undefined;
        if (prepared) this.stats.valuesPreencoded++;
        if (!encoded) {
          const raw = canonical(input);
          if (raw === undefined) throw Error("index value must be JSON serializable");
          encoded = { size: this.codec.byteLength(raw), raw };
          this.stats.valuesSerialized++;
          if (primitive) primitives.set(input, encoded);
        }
        // Inline equality is exact canonical JSON equality, not a hash of a
        // hash. Large values keep their independent content-address boundary.
        encoded.value ??=
          encoded.size <= this.inlineBytes ? "~" + encoded.raw : this.codec.digest(encoded.raw);
        edits.set(key, { key, ...encoded });
      }
    }
    if (root) await this.load(root);
    const { layout: _layout, ...desc } = root ?? {};
    const result = await this.mutate(
      root ? desc : null,
      [...edits.values()].sort((a, b) => compare(a.key, b.key)),
    );
    return {
      root: result ? { layout: this.layout, ...result } : null,
      addedLeaves: this.delta(this.added, this.removed, this.addedOrder),
      removedLeaves: this.delta(this.removed, this.added, this.removedOrder),
      counters: { ...this.stats },
    };
  }

  async entries(root) {
    root = root && { ...root };
    this.begin(root);
    if (!root) return [];
    const result = [];
    for (const row of await this.flatten(root)) {
      result.push([row.key, await this.readValue(row)]);
    }
    return result;
  }

  async readValue(row) {
    if (row.inline !== undefined) {
      this.stats.inlineValuesRead++;
      return JSON.parse(row.inline);
    }
    let raw = this.values.get(row.value);
    if (!raw) {
      raw = await this.store.get(row.value);
      if (!raw || raw.length !== row.size) throw Error(`missing/corrupt index value: ${row.value}`);
      this.values.set(row.value, raw);
      this.stats.valuesRead++;
    }
    return JSON.parse(this.codec.decode(raw));
  }

  async getMany(root, keys, sizesOnly = false) {
    root = root && { ...root };
    keys = [...keys];
    const result = new Map();
    for (const key of keys) {
      if (typeof key !== "string") throw Error("invalid index lookup key");
      result.set(key, undefined);
    }
    const ordered = [...result.keys()].sort(compare);
    this.begin(root);
    if (root) await this.load(root);
    const visit = async (descriptor, begin, end, budget) => {
      if (begin === end) return;
      const node = await this.load(descriptor);
      if (node.kind === "branch") {
        let at = begin;
        const groups = [];
        for (const child of node.children) {
          while (at < end && ordered[at] < child.first) at++;
          const start = at;
          while (at < end && ordered[at] <= child.last) at++;
          if (start < at) groups.push({ child, begin: start, end: at });
          if (at === end) break;
        }
        await mapBudget(groups, budget, (group, childBudget) =>
          visit(group.child, group.begin, group.end, childBudget),
        );
      } else {
        // Route a batch once, then merge the ordered requests with its leaf.
        // The former point-by-point walk scanned the same leaf for every key.
        let lo = 0,
          hi = node.rows.length;
        while (lo < hi) {
          this.stats.lookupRowComparisons++;
          const mid = (lo + hi) >>> 1;
          if (node.rows[mid].key < ordered[begin]) lo = mid + 1;
          else hi = mid;
        }
        for (let at = begin, rowAt = lo; at < end && rowAt < node.rows.length;) {
          this.stats.lookupRowComparisons++;
          const row = node.rows[rowAt],
            key = ordered[at];
          if (row.key < key) rowAt++;
          else if (row.key > key) at++;
          else {
            result.set(key, sizesOnly ? row.size : await this.readValue(row));
            at++;
            rowAt++;
          }
        }
      }
    };
    if (root && ordered.length) await visit(root, 0, ordered.length, this.concurrency);
    return result;
  }

  async range(root, options = {}) {
    const { pages, counters } = await this.rangeMany(root, [options]);
    return { ...pages[0], counters };
  }

  async inspect(root) {
    root = root && { ...root };
    this.begin(root);
    // This operation owns every parsed node. Returning it transfers that object
    // graph to the caller; no future operation can observe caller mutations.
    return root ? await this.load(root) : null;
  }

  async rangeMany(root, requests) {
    root = root && { ...root };
    const ranges = [...requests].map(({ gte = "", lt, after, limit = Infinity }) => {
      if (
        typeof gte !== "string" ||
        (lt !== undefined && typeof lt !== "string") ||
        (after !== undefined && typeof after !== "string") ||
        !(limit === Infinity || (Number.isSafeInteger(limit) && limit > 0))
      )
        throw Error("invalid index range");
      return { gte, lt, after, limit };
    });
    this.begin(root);
    if (root) await this.load(root); // even empty ranges validate their root
    const disjoint = ranges
      .map((range, i) => ({ ...range, i, done: false }))
      .filter((range) =>
        range.lt !== undefined &&
        (range.gte >= range.lt || (range.after !== undefined && range.after >= range.lt))
          ? false
          : true,
      )
      .sort((a, b) => compare(a.gte, b.gte));
    if (
      ranges.length > 1 &&
      disjoint.every((range, i) => range.lt !== undefined && (!i || disjoint[i - 1].lt <= range.gte))
    ) {
      const pages = ranges.map(() => ({ entries: [], next: null }));
      const visit = async (descriptor, begin, end) => {
        const node = await this.load(descriptor);
        if (node.kind === "branch") {
          let start = begin;
          for (const child of node.children) {
            while (start < end && (disjoint[start].done || disjoint[start].lt <= child.first)) start++;
            let stop = start;
            while (stop < end && disjoint[stop].gte <= child.last) stop++;
            if (start < stop) await visit(child, start, stop);
          }
        } else {
          let at = begin;
          for (const row of node.rows) {
            while (at < end && (disjoint[at].done || row.key >= disjoint[at].lt)) at++;
            if (at === end) break;
            this.stats.rangeRowChecks++;
            const range = disjoint[at],
              page = pages[range.i];
            if (row.key < range.gte || (range.after !== undefined && row.key <= range.after)) continue;
            if (page.entries.length === range.limit) {
              page.next = page.entries.at(-1)[0];
              range.done = true;
            } else page.entries.push([row.key, await this.readValue(row)]);
          }
        }
      };
      if (root && disjoint.length) await visit(root, 0, disjoint.length);
      return { pages, counters: { ...this.stats } };
    }
    const pages = [];
    for (const { gte, lt, after, limit } of ranges) {
      const empty = lt !== undefined && (gte >= lt || (after !== undefined && after >= lt));
      const rows = [],
        pending = root && !empty ? [root] : [];
      const overlaps = (node) =>
        node.last >= gte &&
        (lt === undefined || node.first < lt) &&
        (after === undefined || node.last > after);
      let next = null;
      while (pending.length) {
        const descriptor = pending.pop();
        if (!overlaps(descriptor)) continue;
        const node = await this.load(descriptor);
        if (node.kind === "branch") {
          for (let i = node.children.length - 1; i >= 0; i--)
            if (overlaps(node.children[i])) pending.push(node.children[i]);
          continue;
        }
        for (const row of node.rows) {
          this.stats.rangeRowChecks++;
          if (row.key < gte || (after !== undefined && row.key <= after)) continue;
          if (lt !== undefined && row.key >= lt) break;
          if (rows.length === limit) {
            next = rows.at(-1)[0];
            break;
          }
          rows.push([row.key, await this.readValue(row)]);
        }
        if (next !== null) break;
      }
      pages.push({ entries: rows, next });
    }
    return { pages, counters: { ...this.stats } };
  }
}

/** Each operation owns its read cache and delta accounting. Concurrent branches
 * may share the CAS, but can never mix receipts or reuse stale validation.
 * options.concurrency bounds independent asynchronous subtrees; it does
 * not participate in the persisted layout or change canonical tree bytes. */
export class IndexTree {
  constructor(store, limits, codec = portableIndexCodec, options) {
    const config = new IndexTreeOperation(store, limits, codec, options);
    this.codec = codec;
    this.store = store;
    this.options = Object.freeze({ concurrency: config.concurrency });
    this.limits = Object.freeze({
      maxEntries: config.maxEntries,
      maxBytes: config.maxBytes,
      inlineBytes: config.inlineBytes,
    });
    this.layout = config.layout;
  }

  async operation(method, args) {
    const operation = new IndexTreeOperation(this.store, this.limits, this.codec, this.options);
    const result = await operation[method](...args);
    // Convenience diagnostics for a single caller; apply() also returns its
    // own counters so concurrent callers do not depend on completion order.
    this.stats = { ...operation.stats };
    return result;
  }

  apply(root, mutations) {
    return this.operation("apply", [root, mutations]);
  }
  entries(root) {
    return this.operation("entries", [root]);
  }
  getMany(root, keys) {
    return this.operation("getMany", [root, keys]);
  }
  /** Verified leaf metadata only: estimates work without reading large values.
   * This does NOT audit the referenced value objects; normal reads still do. */
  sizes(root, keys) {
    return this.operation("getMany", [root, keys, true]);
  }
  range(root, options) {
    return this.operation("range", [root, options]);
  }
  rangeMany(root, options) {
    return this.operation("rangeMany", [root, options]);
  }
  /** Checked single-node access for wire exporters; does not walk descendants. */
  inspect(root) {
    return this.operation("inspect", [root]);
  }
}
