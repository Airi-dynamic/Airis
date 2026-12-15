/** Session-scoped immutable delivery manifests. SQLite stores only generation
 * roots; output parts and payloads use the existing authenticated CAS. Evicting
 * decoded manifests must never revoke a URL held by an open reader. */
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { ContentStore } from "../storage/store.mjs";
import { OutputSnapshot } from "../output/output-snapshot.mjs";
import { acquireReader } from "../storage/cache/disk-lifecycle.mjs";

const validHash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const validScope = (value) => ["complete", "units", "page", "search"].includes(value);
export class DevelopmentManifests {
  constructor(directory, { maxEntries = 8, maxBytes = 64 * 2 ** 20 } = {}) {
    this.db = new DatabaseSync(path.join(directory, "delivery.sqlite"));
    this.db.exec(`CREATE TABLE IF NOT EXISTS deliveries (
      scope TEXT NOT NULL, generation TEXT NOT NULL, root TEXT NOT NULL,
      body TEXT NOT NULL, base TEXT NOT NULL, PRIMARY KEY(scope,generation))`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS resources (
      hash TEXT NOT NULL, name TEXT NOT NULL, root TEXT NOT NULL,
      PRIMARY KEY(hash,name))`);
    this.entries = new Map();
    this.bytes = 0;
    this.pending = new Map();
    this.leases = new Map();
    this.closed = false;
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
  }
  key(scope, generation) {
    if (!validScope(scope) || !validHash(generation)) throw Error("invalid development manifest identity");
    if (this.closed) throw Error("development manifests closed");
    return scope + ":" + generation;
  }
  // Register only after a generation receipt has admitted the reference.
  // The HTTP endpoint verifies bytes before either a 200 or 304 response.
  admitResource(hash, name, root) {
    if (!validHash(hash) || !path.isAbsolute(root)) throw Error("invalid admitted resource");
    this.db.prepare("INSERT OR IGNORE INTO resources VALUES(?,?,?)").run(hash, name, root);
  }
  resource(hash, name) {
    return this.db.prepare("SELECT root FROM resources WHERE hash=? AND name=?").get(hash, name);
  }
  async hold(root) {
    if (!this.leases.has(root)) {
      const pending = acquireReader(root, {
        reason: "development resource generations",
        waitMs: 60000,
      }).catch((error) => {
        this.leases.delete(root);
        throw error;
      });
      this.leases.set(root, pending);
    }
    await this.leases.get(root);
  }
  row(scope, generation) {
    this.key(scope, generation);
    return this.db
      .prepare("SELECT root,body,base FROM deliveries WHERE scope=? AND generation=?")
      .get(scope, generation);
  }
  remember(key, value, bytes) {
    if (this.entries.has(key)) {
      this.bytes -= this.entries.get(key).bytes;
      this.entries.delete(key);
    }
    if (bytes > this.maxBytes || !this.maxEntries) return;
    while (
      this.entries.size &&
      (this.entries.size >= this.maxEntries || this.bytes + bytes > this.maxBytes)
    ) {
      const oldest = this.entries.keys().next().value;
      this.bytes -= this.entries.get(oldest).bytes;
      this.entries.delete(oldest);
    }
    this.entries.set(key, { value, bytes });
    this.bytes += bytes;
  }
  async descriptor(scope, generation) {
    const row = this.row(scope, generation);
    if (!row) return null;
    if (!validHash(row.body) || typeof row.root !== "string" || !path.isAbsolute(row.root))
      throw Error("corrupt development manifest pointer");
    await this.hold(row.root);
    const store = new ContentStore(row.root),
      bytes = await store.get(row.body);
    if (!bytes) throw Error("missing/corrupt development manifest");
    const value = JSON.parse(bytes);
    if (
      value.version !== 1 ||
      value.scope !== scope ||
      value.generation !== generation ||
      value.artifactRoot !== row.root ||
      value.base !== row.base ||
      typeof value.base !== "string"
    )
      throw Error("development manifest identity mismatch");
    if (
      scope === "search" &&
      (!validHash(value.baseGeneration) ||
        !value.pageDrafts ||
        typeof value.pageDrafts !== "object" ||
        Array.isArray(value.pageDrafts) ||
        Object.entries(value.pageDrafts).some(
          ([file, generation]) =>
            !file ||
            file.startsWith("/") ||
            file.includes("\\") ||
            file.split("/").some((part) => part === "." || part === "..") ||
            !validHash(generation),
        ))
    )
      throw Error("invalid search document generations");
    return { value, bytes: bytes.length, store };
  }
  async get(scope, generation) {
    const key = this.key(scope, generation),
      known = this.entries.get(key);
    if (known) {
      this.entries.delete(key);
      this.entries.set(key, known);
      return known.value;
    }
    const stored = await this.descriptor(scope, generation);
    if (!stored) return null;
    const { outputParts, ...metadata } = stored.value;
    const snapshot = await OutputSnapshot.read(stored.store, outputParts);
    const value = { ...metadata, snapshot };
    this.remember(key, value, stored.bytes + outputParts.shards.reduce((n, part) => n + part.bytes, 0));
    return value;
  }
  /** Deferred shard loads read one output partition, not an entire receipt. */
  async lookup(scope, generation, relative) {
    const key = this.key(scope, generation),
      known = this.entries.get(key);
    if (known) return { ...known.value, hash: known.value.snapshot.get(relative) };
    const stored = await this.descriptor(scope, generation);
    if (!stored) return null;
    return {
      ...stored.value,
      hash: await OutputSnapshot.lookup(stored.store, stored.value.outputParts, relative),
    };
  }
  async publish(scope, view, { outputs, signal, beforePublish } = {}) {
    const key = this.key(scope, view.generation);
    // Different selections of the same generation may finish concurrently.
    // Merge only after the preceding publication; failure does not poison retry.
    const preceding = this.pending.get(key);
    const operation = (async () => {
      await preceding?.catch(() => {});
      this.key(scope, view.generation);
      signal?.throwIfAborted();
      await this.hold(view.artifactRoot);
      const previous = await this.get(scope, view.generation);
      if (previous && (previous.base !== view.base || previous.artifactRoot !== view.artifactRoot))
        throw Error("development generation base changed without a new generation");
      if (previous && outputs)
        for (const [name, body] of Object.entries(outputs)) {
          const old = previous.snapshot.get(name);
          if (old !== undefined && old !== body)
            throw Error("immutable development resource changed: " + name);
        }
      const check = () => {
        signal?.throwIfAborted();
        beforePublish?.();
        signal?.throwIfAborted();
        this.key(scope, view.generation);
      };
      if (previous && !outputs) {
        check();
        return previous;
      }
      const snapshot = outputs ? (previous?.snapshot ?? view.snapshot).patch(outputs, []) : view.snapshot;
      if (previous && snapshot === previous.snapshot) {
        check();
        return previous;
      }
      const store = new ContentStore(view.artifactRoot),
        outputParts = await snapshot.persist(store);
      const value = {
        version: 1,
        scope,
        generation: view.generation,
        base: view.base,
        artifactRoot: view.artifactRoot,
        outputParts,
        ...(scope === "search"
          ? { pageDrafts: view.pageDrafts, baseGeneration: view.baseGeneration, counts: view.counts }
          : {}),
      };
      const bytes = Buffer.from(JSON.stringify(value)),
        body = await store.put(bytes);
      check();
      this.db
        .prepare(
          "INSERT INTO deliveries VALUES(?,?,?,?,?) ON CONFLICT(scope,generation) DO UPDATE SET body=excluded.body",
        )
        .run(scope, view.generation, view.artifactRoot, body, view.base);
      const result = { ...view, snapshot };
      this.remember(key, result, bytes.length + outputParts.shards.reduce((n, part) => n + part.bytes, 0));
      return result;
    })();
    this.pending.set(key, operation);
    try {
      return await operation;
    } finally {
      if (this.pending.get(key) === operation) this.pending.delete(key);
    }
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    await Promise.allSettled([...this.pending.values()]);
    this.db.close();
    this.entries.clear();
    this.bytes = 0;
    const results = await Promise.allSettled([...this.leases.values()].map(async (lease) => (await lease)()));
    this.leases.clear();
    const failure = results.find((row) => row.status === "rejected");
    if (failure) throw failure.reason;
  }
}
