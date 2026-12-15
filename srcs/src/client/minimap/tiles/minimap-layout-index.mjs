/** Content addresses survive geometry changes. A Fenwick tree keeps updates and
 * address lookups logarithmic; pixels never participate in this index. */
export class MinimapLayoutIndex {
  constructor(rows) {
    this.rows = rows.map((row) => ({
      ...row,
      gap: row.gap ?? 0,
      extent: Math.max(0, (row.gap ?? 0) + Math.max(0, row.height)),
    }));
    this.byId = new Map(this.rows.map((row, i) => [row.id, i]));
    this.byAddress = new Map(this.rows.map((row, i) => [row.address ?? row.id, i]));
    this.tree = new Float64Array(this.rows.length + 1);
    this.rows.forEach((row, i) => this.add(i, row.extent));
    this.revision = 0;
  }
  /** Measurement can renew DOM bindings without changing any coordinates. */
  reconcile(rows) {
    if (rows.length !== this.rows.length || rows.some((row, i) => row.id !== this.rows[i].id)) {
      const next = new MinimapLayoutIndex(rows);
      this.rows = next.rows;
      this.byId = next.byId;
      this.byAddress = next.byAddress;
      this.tree = next.tree;
      this.revision++;
      return {
        geometryChanged: true,
        topologyChanged: true,
        bindingIds: [],
        retiredRoots: [],
        addressesChanged: true,
      };
    }
    const revision = this.revision;
    const bindingIds = [],
      retiredRoots = [];
    let addressesChanged = false;
    for (let i = 0; i < rows.length; i++) {
      const next = rows[i],
        row = this.rows[i];
      const bindingChanged =
        row.root !== next.root ||
        Boolean(row.exact) !== Boolean(next.exact) ||
        row.slot !== next.slot ||
        row.subflows !== next.subflows;
      if (row.root !== next.root && row.root) retiredRoots.push(row.root);
      addressesChanged ||= row.address !== next.address;
      const previousHeight = row.height;
      this.update(row.id, next.height, next.gap ?? 0);
      if (bindingChanged || row.height !== previousHeight) bindingIds.push(row.id);
      // update owns the numeric tolerance and the existing Fenwick tree. Fresh
      // roots, slots and subflows still replace their previous bindings.
      const { height, gap, extent } = row;
      Object.assign(row, next, { height, gap, extent });
    }
    if (addressesChanged) this.byAddress = new Map(this.rows.map((row, i) => [row.address ?? row.id, i]));
    return {
      geometryChanged: this.revision !== revision,
      topologyChanged: false,
      bindingIds,
      retiredRoots,
      addressesChanged,
    };
  }
  add(index, delta) {
    for (let i = index + 1; i < this.tree.length; i += i & -i) this.tree[i] += delta;
  }
  prefix(count) {
    let result = 0;
    for (let i = count; i > 0; i -= i & -i) result += this.tree[i];
    return result;
  }
  get total() {
    return this.prefix(this.rows.length);
  }
  top(index) {
    return this.prefix(index) + (this.rows[index]?.gap ?? 0);
  }
  update(id, height, gap) {
    const i = this.byId.get(id);
    if (i === undefined) return false;
    const row = this.rows[i];
    const nextGap = gap ?? row.gap ?? 0,
      next = Math.max(0, Math.max(0, height) + nextGap);
    if (Math.abs(height - row.height) < 1 / 64 && Math.abs(nextGap - row.gap) < 1 / 64) return false;
    this.add(i, next - row.extent);
    row.height = Math.max(0, height);
    row.gap = nextGap;
    row.extent = next;
    this.revision++;
    return true;
  }
  at(y) {
    if (!this.rows.length) return -1;
    let index = 0,
      sum = 0;
    for (let bit = 2 ** Math.floor(Math.log2(this.rows.length)); bit; bit >>= 1) {
      const next = index + bit;
      if (next < this.tree.length && sum + this.tree[next] <= y) {
        index = next;
        sum += this.tree[next];
      }
    }
    return Math.min(index, this.rows.length - 1);
  }
  locate(y) {
    const index = this.at(Math.max(0, y));
    if (index < 0) return null;
    const row = this.rows[index],
      top = this.top(index);
    return {
      id: row.address ?? row.id,
      fraction: Math.max(0, Math.min(1, (y - top) / Math.max(1, row.height))),
      index,
    };
  }
  position(address) {
    const i = this.byAddress.get(address.id) ?? this.byId.get(address.id);
    return i === undefined
      ? null
      : this.top(i) + this.rows[i].height * Math.max(0, Math.min(1, address.fraction));
  }
  range(from, to) {
    const result = [];
    for (let i = Math.max(0, this.at(from)); i < this.rows.length; i++) {
      const top = this.top(i),
        row = this.rows[i];
      if (top > to) break;
      if (row.height > 0 && top + row.height >= from) result.push({ ...row, index: i, top });
    }
    return result;
  }
}
