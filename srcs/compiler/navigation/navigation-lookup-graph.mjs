/** Bounded lookup accelerator; general reads and closure audits stay uncached. */
import { NavigationGraph, validateRef } from "../symbols/symbols-graph.mjs";
import { digest } from "../storage/content-identity.mjs";
import { observeFileStamp as observe } from "../storage/dependencies/file-stamp.mjs";
import path from "node:path";

export class NavigationLookupGraph extends NavigationGraph {
  #nodes = new Map();
  #pendingReads = new Map();
  #bytes = 0;
  #drop(key) {
    const known = this.#nodes.get(key);
    if (known) {
      this.#bytes -= known.bytes;
      this.#nodes.delete(key);
    }
  }
  async #table(ref) {
    validateRef(ref);
    const key = ref.hash + ":" + ref.data + ":" + ref.bytes,
      file = this.store.file(ref.hash),
      before = observe(file);
    const known = this.#nodes.get(key);
    if (known && before && known.stamp === before.stamp && known.stable) {
      this.#nodes.delete(key);
      this.#nodes.set(key, known);
      return known.node;
    }
    this.#drop(key);
    if (this.#pendingReads.has(key)) return this.#pendingReads.get(key);
    const task = (async () => {
      const node = await this.read(ref);
      if (node.kind !== "table") throw Error("expected navigation table");
      const after = observe(file);
      if (
        before &&
        after &&
        before.stamp === after.stamp &&
        before.stable &&
        after.stable &&
        ref.bytes <= 32 * 2 ** 20
      ) {
        this.#nodes.set(key, { node, stamp: after.stamp, stable: true, bytes: ref.bytes });
        this.#bytes += ref.bytes;
        while (this.#nodes.size > 512 || this.#bytes > 32 * 2 ** 20)
          this.#drop(this.#nodes.keys().next().value);
      }
      return node;
    })();
    this.#pendingReads.set(key, task);
    try {
      return await task;
    } finally {
      this.#pendingReads.delete(key);
    }
  }
  async lookup(root, key) {
    let ref = root,
      depth = 0;
    const route = digest(key);
    while (ref) {
      const node = await this.#table(ref);
      // A caller must not mutate the private memo through a returned table value.
      if (node.entries) return structuredClone(node.entries.find(([name]) => name === key)?.[1]);
      if (++depth > 64) throw Error("invalid navigation table depth");
      ref = node.children[route[depth - 1]];
    }
    return undefined;
  }
}
// One bounded table cache per retained store, shared across collection capture
// phases. Exact file witnesses are still checked by lookup on every request;
// root/context validation and complete closure reads remain uncached.
const stores = new Map();
export function navigationLookupGraph(cache) {
  const key = path.resolve(cache);
  let graph = stores.get(key);
  if (graph) stores.delete(key);
  else graph = new NavigationLookupGraph(key);
  stores.set(key, graph);
  while (stores.size > 4) stores.delete(stores.keys().next().value);
  return graph;
}
