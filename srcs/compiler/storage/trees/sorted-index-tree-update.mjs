import { IndexTreeOperation } from "../../../src/shared/search/index-tree.mjs";
import { logicalAddressCodec } from "../../logical/composition/logical-address-codec.mjs";

const common = (a, b) => {
  let end = 0;
  while (end < a.length && a[end] === b[end]) end++;
  return a.slice(0, end);
};

/** A sorted mutation spool owns the full change set. Only one changed radix
 * frontier and a bounded leaf's values enter memory; unchanged subtrees keep
 * their descriptors without being loaded or copied through a cold writer. */
export class SortedIndexTreeUpdate extends IndexTreeOperation {
  constructor(store, limits, { signal, mutations, onApplied }) {
    super(store, limits, logicalAddressCodec);
    this.signal = signal;
    this.mutations = mutations;
    this.onApplied = onApplied;
  }

  release() {
    this.nodes.clear();
    this.summaries.clear();
    this.encoded.clear();
    this.values.clear();
    this.inlineValues.clear();
    this.added.clear();
    this.removed.clear();
  }

  edit({ key, value: raw }) {
    if (raw === null) return { key, value: null };
    const size = this.codec.byteLength(raw);
    this.stats.valuesPreencoded++;
    return {
      key,
      raw,
      size,
      value: size <= this.inlineBytes ? "~" + raw : this.codec.digest(raw),
    };
  }

  async visit(descriptor, carried, prefix) {
    await Promise.resolve();
    this.signal?.throwIfAborted();
    const edits = this.mutations.rows(prefix, this.maxEntries + 1);
    if (!edits.length) return descriptor ?? this.build(carried ?? []);
    const node = descriptor && (await this.load(descriptor)),
      rows = carried ?? (node?.kind === "leaf" ? node.rows : null);
    if ((!node || rows) && edits.length <= this.maxEntries) {
      const merged = new Map((rows ?? []).map((row) => [row.key, row]));
      let changed = false;
      for (const input of edits) {
        const row = this.edit(input);
        if (row.value === null) changed = merged.delete(row.key) || changed;
        else if (merged.get(row.key)?.value !== row.value) {
          merged.set(row.key, row);
          changed = true;
        }
      }
      // Prefix probes above this leaf can see the same edit many times.
      // Each mutation is consumed once here, including no-op replacements.
      this.onApplied?.(edits.length);
      if (descriptor && !changed) return descriptor;
      return this.build([...merged.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)));
    }
    const lastEdit = this.mutations.last(prefix),
      oldFirst = descriptor?.first ?? rows?.[0]?.key,
      oldLast = descriptor?.last ?? rows?.at(-1)?.key,
      first = oldFirst !== undefined && oldFirst < edits[0].key ? oldFirst : edits[0].key,
      last = oldLast !== undefined && oldLast > lastEdit.key ? oldLast : lastEdit.key,
      branchPrefix = common(this.encodeKey(first), this.encodeKey(last)),
      groups = new Map();
    if (rows) {
      for (const row of rows) {
        const digit = this.encodeKeyDigit(row.key, branchPrefix.length);
        if (!groups.has(digit)) groups.set(digit, { rows: [] });
        groups.get(digit).rows.push(row);
      }
    } else if (descriptor) {
      const children = node.prefix === branchPrefix ? node.children : [descriptor];
      for (const child of children)
        groups.set(this.encodeKeyDigit(child.first, branchPrefix.length), { descriptor: child });
    }
    for (const digit of this.mutations.digits(branchPrefix)) if (!groups.has(digit)) groups.set(digit, {});
    const children = [];
    for (const [digit, group] of [...groups].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      children.push(await this.visit(group.descriptor, group.rows, branchPrefix + digit));
      // Parent descriptors and its at-most-one old leaf stay on this stack.
      // Completed sibling nodes do not become a document-sized parsed cache.
      this.release();
    }
    if (
      descriptor &&
      node.kind === "branch" &&
      node.prefix === branchPrefix &&
      children.length === node.children.length &&
      children.every((child, index) => child?.ref === node.children[index].ref)
    )
      return descriptor;
    return this.branch(children, 1, []);
  }

  async write(root) {
    this.begin(root);
    const { layout: _layout, ...descriptor } = root ?? {},
      result = await this.visit(root ? descriptor : null, null, "");
    this.release();
    return { root: result ? { layout: this.layout, ...result } : null, counters: { ...this.stats } };
  }
}

/** Fixed-width UTF-16 bytes have the same order as the existing radix codec.
 * Prefix seeks keep the updater's active mutation values bounded by one leaf. */
export function sortedIndexMutationRanges(database, table = "entries") {
  const predicates = ["sort>=? AND sort<?", "sort>=?", "sort=?"],
    rows = predicates.map((where) =>
      database.prepare(`SELECT key,value FROM ${table} WHERE ${where} ORDER BY sort LIMIT ?`),
    ),
    last = predicates.map((where) =>
      database.prepare(`SELECT key FROM ${table} WHERE ${where} ORDER BY sort DESC LIMIT 1`),
    ),
    digits = predicates.map((where) =>
      database.prepare(
        `SELECT DISTINCT substr(lower(hex(sort)) || '!',?,1) AS digit FROM ${table} WHERE ${where}`,
      ),
    ),
    bounds = (prefix) => {
      if (prefix.endsWith("!")) return [2, [Buffer.from(prefix.slice(0, -1), "hex")]];
      const lower = Buffer.from(prefix.length % 2 ? prefix + "0" : prefix, "hex");
      let at = prefix.length - 1;
      while (at >= 0 && prefix[at] === "f") at--;
      if (at < 0) return [1, [lower]];
      const next = prefix.slice(0, at) + (parseInt(prefix[at], 16) + 1).toString(16),
        upper = Buffer.from(next.length % 2 ? next + "0" : next, "hex");
      return [0, [lower, upper]];
    };
  return {
    rows(prefix, limit) {
      const [kind, args] = bounds(prefix);
      return rows[kind].all(...args, limit);
    },
    last(prefix) {
      const [kind, args] = bounds(prefix);
      return last[kind].get(...args);
    },
    digits(prefix) {
      const [kind, args] = bounds(prefix);
      return digits[kind].all(prefix.length + 1, ...args).map((row) => row.digit);
    },
  };
}
