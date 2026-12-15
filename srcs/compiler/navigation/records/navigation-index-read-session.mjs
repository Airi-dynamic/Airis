import { IndexTree } from "../../index/index-tree.mjs";
import { IndexTreeOperation } from "../../../src/shared/search/index-tree.mjs";
import { ResidentCacheBudget } from "../../storage/cache/resident-cache-budget.mjs";

export const NAVIGATION_INDEX_DEFAULT_CACHE_BYTES = 64 * 2 ** 20;
export const navigationIndexReadBudget = (memoryBytes) =>
  Math.min(768 * 2 ** 20, Math.floor(memoryBytes / 64));

/** Keep checked private tree pages only while one navigation delta is owned.
 * A digest seals the parsed page; every lookup still checks the incoming
 * descriptor against that page. Values are decoded afresh for each caller. */
export class NavigationIndexReadSession {
  #pages = new Map();
  #budget;

  constructor(store, maxBytes = NAVIGATION_INDEX_DEFAULT_CACHE_BYTES) {
    this.store = store;
    this.#budget = new ResidentCacheBudget(maxBytes);
    this.hits = 0;
    this.peakBytes = 0;
  }

  find(ref) {
    const page = this.#pages.get(ref);
    page?.lease.touch();
    if (page) this.hits++;
    return page;
  }

  remember(ref, layout, node, summary) {
    if (this.#pages.has(ref)) return;
    const bytes =
      node.kind === "leaf"
        ? 512 + 4 * summary.bytes + 128 * node.rows.length
        : 512 + 768 * node.children.length;
    if (!Number.isSafeInteger(bytes)) return;
    const lease = this.#budget.claim(bytes, () => this.#pages.delete(ref));
    if (!lease) return;
    this.#pages.set(ref, { layout, node, summary, lease });
    this.peakBytes = Math.max(this.peakBytes, this.#budget.bytes);
  }
}

export class NavigationIndexOperation extends IndexTreeOperation {
  constructor({ store, limits, codec, options }, session) {
    super(store, limits, codec, options);
    if (session && session.store !== store) throw Error("navigation index read session store mismatch");
    this.session = session;
  }

  async load(descriptor) {
    const ref = descriptor?.ref;
    if (!this.session || this.nodes.has(ref)) return super.load(descriptor);
    const cached = this.session.find(ref);
    if (cached?.layout === this.layout) {
      this.nodes.set(ref, Promise.resolve(cached.node));
      this.summaries.set(ref, cached.summary);
    }
    const node = await super.load(descriptor);
    if (!cached) this.session.remember(ref, this.layout, node, this.summaries.get(ref));
    return node;
  }
}

export class NavigationIndexTree extends IndexTree {
  constructor(store, limits, options) {
    super(store, limits, options);
    this.session = options?.readSession;
  }

  createOperation() {
    return new NavigationIndexOperation(this, this.session);
  }

  async operation(method, args) {
    // inspect can export a mutable node and must retain its own parsed graph.
    if (!["getMany", "apply"].includes(method)) return super.operation(method, args);
    const operation = this.createOperation();
    const result = await operation[method](...args);
    this.stats = { ...operation.stats };
    return result;
  }
}
