import path from "node:path";
import { canonical, digest } from "../../storage/content-identity.mjs";
import { ContentStore } from "../../storage/store.mjs";
import { SearchBuildPool } from "../workers/search-build-pool.mjs";
import { WorkBudget } from "../../execution/work-budget.mjs";
const HASH = /^[a-f0-9]{64}$/u;

/** Freeze only search contracts. The ordinary overlay producer remains the
 * single implementation for committed builds and development demand. */
export async function captureDevelopmentSearch(store, collections, indexFile) {
  const records = {};
  for (const [id, value] of Object.entries(collections)) {
    const record = {
      searchAlgorithmKey: value.searchAlgorithmKey,
      includeInSite: value.includeInSite,
      docs: Object.fromEntries(
        Object.entries(value.docs ?? {}).map(([name, doc]) => [name, { search: doc.search }]),
      ),
      outputs: value.outputs,
    };
    records[id] = await store.put(JSON.stringify(record));
  }
  return store.put(JSON.stringify({ version: 1, indexFile, collections: records }));
}

export class DevelopmentSearch {
  constructor({ cacheRoot }) {
    this.store = new ContentStore(cacheRoot);
    this.pool = new SearchBuildPool(
      { workers: 1, compression: 1, io: 1, memoryBytes: 512 * 2 ** 20, searchTextOverlap: false },
      { limit: 1, retainIdle: false },
    );
    this.budget = new WorkBudget({ workers: 1, memoryBytes: 1 });
    this.closed = false;
    this.pending = new Set();
  }
  async read(body) {
    if (!HASH.test(body ?? "")) throw Error("invalid development search identity");
    const bytes = await this.store.get(body);
    if (!bytes) throw Error("missing development search evidence; rebuild baseline");
    return JSON.parse(bytes);
  }
  produce(reference, pages, { signal } = {}) {
    if (this.closed) throw Error("development search is closed");
    const operation = this.budget.run(1, async () => {
      signal?.throwIfAborted();
      if (this.closed) throw Error("development search closed before admission");
      const root = await this.read(reference);
      if (
        root.version !== 1 ||
        !root.collections ||
        typeof root.indexFile !== "string" ||
        path.basename(root.indexFile) !== root.indexFile
      )
        throw Error("invalid search capsule");
      const updates = new Map();
      for (const page of pages) {
        if (!root.collections[page.collection] || !page.search)
          throw Error("page lacks captured search context");
        const collection = updates.get(page.collection) ?? new Map();
        if (collection.has(page.search.relative)) throw Error("duplicate search replacement");
        collection.set(page.search.relative, page.search);
        updates.set(page.collection, collection);
      }
      const outputs = {},
        catalog = [],
        counts = {};
      const identity = digest(canonical([reference, pages.map((page) => [page.collection, page.search])]));
      for (const [id, body] of Object.entries(root.collections).sort(([a], [b]) => a.localeCompare(b))) {
        signal?.throwIfAborted();
        const previous = await this.read(body);
        let index = previous.outputs?.[id + "/" + root.indexFile];
        const changes = updates.get(id);
        if (changes) {
          for (const name of changes.keys())
            if (!previous.docs[name]?.search) throw Error("uncaptured search document");
          const pageRefs = Object.entries(previous.docs).map(([name, doc]) => {
            if (!doc.search) throw Error("baseline search projection is missing");
            return changes.get(name) ?? doc.search;
          });
          const result = await this.pool.run(
            {
              collection: id,
              directory: path.join(this.store.root, "development-search", identity, id),
              indexFile: root.indexFile,
              pageRefs,
              previous,
              cacheRoot: this.store.root,
              algorithmKey: previous.searchAlgorithmKey,
            },
            {
              signal,
              recoverProjection: () => {
                throw Error("missing captured projection; rebuild baseline");
              },
            },
          );
          for (const [name, hash] of Object.entries(result.outputs)) outputs[id + "/" + name] = hash;
          for (const [key, value] of Object.entries(result.counts))
            if (typeof value === "number") counts[key] = (counts[key] ?? 0) + value;
          index = result.outputs[root.indexFile];
        }
        if (previous.includeInSite) {
          const manifest = await this.read(index);
          catalog.push({ name: id, file: id + "/" + root.indexFile, version: manifest.version });
        }
      }
      outputs[root.indexFile] = await this.store.put(
        JSON.stringify({ v: 5, collection: "site", collections: catalog }),
      );
      signal?.throwIfAborted();
      if (this.closed) throw Error("development search closed before publication");
      return { outputs, counts, identity };
    });
    this.pending.add(operation);
    operation.then(
      () => this.pending.delete(operation),
      () => this.pending.delete(operation),
    );
    return operation;
  }
  async close() {
    this.closed = true;
    await Promise.allSettled([...this.pending]);
    await this.pool.close();
  }
}
