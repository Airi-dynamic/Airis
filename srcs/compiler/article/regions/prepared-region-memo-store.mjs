/** Private memo rows have no public pathname authority. Each
 * returned result owns and authenticates its bytes; the normal node verifier
 * and referenced-object restoration still run in CompilerSession. */
import path from "node:path";
import { mkdir, lstat, realpath } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import { digest } from "../../storage/content-identity.mjs";
import { admitSemanticWrite } from "../../storage/storage-observation.mjs";
import { createRendererProducedByteScope } from "../../renderer/renderer-produced-bytes.mjs";

// Each private table uses sixteen key shards. Region workers interleave
// semantic queries, region results and unit metadata, so a single table's
// worth of connections constantly reopens the other two. Keep the same
// four MiB page cache allowance across the bounded set of open databases.
const scopes = new AsyncLocalStorage(),
  MAX_CONNECTIONS = 64,
  CACHE_KIB = 4096 / MAX_CONNECTIONS;
export function createPreparedRegionMemoScope() {
  const state = { live: true, connections: new Map(), roots: new Map(), pending: new Set() };
  const producedBytes = createRendererProducedByteScope();
  return Object.freeze({
    run(operation) {
      if (!state.live) throw Error("private memo scope has finished");
      return scopes.run(state, () => producedBytes.run(operation));
    },
    async close() {
      state.live = false;
      await Promise.allSettled([...state.pending]);
      const errors = [];
      try {
        await producedBytes.close();
      } catch (error) {
        errors.push(error);
      }
      for (const file of [...state.connections.keys()]) {
        try {
          forget(state.connections, file);
        } catch (error) {
          errors.push(error);
        }
      }
      state.roots.clear();
      if (errors.length) throw new AggregateError(errors, "private memo scope shutdown failed");
    },
  });
}
export async function withPreparedRegionMemoScope(operation) {
  const scope = createPreparedRegionMemoScope();
  try {
    return await scope.run(operation);
  } finally {
    await scope.close();
  }
}
const unavailable = Object.freeze({ unavailable: true });
const busy = (error) => error?.code === "ERR_SQLITE_ERROR" && [5, 6].includes(error.errcode & 255);
const uninitialized = (error, table = "prepared_memos") =>
  error?.code === "ERR_SQLITE_ERROR" &&
  (error.errcode & 255) === 1 &&
  error.message === "no such table: " + table;
const corrupt = (error) =>
  error?.code === "ERR_SQLITE_ERROR" &&
  ([11, 26].includes(error.errcode & 255) ||
    ((error.errcode & 255) === 1 &&
      /no such (?:table|column)|malformed database schema/u.test(error.message)));
const forget = (connections, file) => {
  const known = connections.get(file);
  if (known) {
    connections.delete(file);
    known.db.close();
  }
};
const identity = (info) => `${info.dev}:${info.ino}`;

// A locator belongs to this task scope, not to a process-wide pathname cache.
// Bound aliases with the same existing connection cap; in-flight adapters may
// retain their own locator until their already tracked operation has drained.
function rootLocator(state, root) {
  let locator = state.roots.get(root);
  if (!locator) {
    locator = { root, physical: null, pending: null };
    state.roots.set(root, locator);
    while (state.roots.size > MAX_CONNECTIONS) state.roots.delete(state.roots.keys().next().value);
  } else {
    state.roots.delete(root);
    state.roots.set(root, locator);
  }
  return locator;
}
async function physicalRoot(locator) {
  if (locator.physical) return locator.physical;
  const pending = (locator.pending ??= realpath(locator.root));
  try {
    return (locator.physical = await pending);
  } finally {
    if (locator.pending === pending) locator.pending = null;
  }
}

async function access(
  state,
  locator,
  directoryName,
  key,
  {
    create = false,
    writable = create,
    beforePublish,
    retract = false,
    table = "prepared_memos",
    initialize,
  } = {},
  operation,
) {
  const { connections } = state;
  let yielded = false;
  const current = () => {
    if (!state.live) throw Error("private memo scope has finished");
    beforePublish?.();
  };
  for (;;) {
    current();
    let file;
    try {
      const resolvedRoot = locator.physical ?? (await physicalRoot(locator));
      current();
      const directory = path.join(resolvedRoot, directoryName);
      file = path.join(directory, key[0] + ".sqlite");
      const opened = connections.get(file);
      if (opened && (!writable || opened.writable)) {
        // The build reader lease excludes legitimate retirement until this
        // task scope closes. The authenticated FD owns this derived memo; no
        // per-row pathname proof is needed. SQL/result/child checks still run.
        connections.delete(file);
        connections.set(file, opened);
        current();
        return operation(opened, file);
      }
      const info = await lstat(file, { bigint: true }).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!info && !create) {
        forget(connections, file);
        return undefined;
      }
      if (!info && create) {
        await admitSemanticWrite(file, 65536);
        current();
        await mkdir(directory, { recursive: true });
      }
      if (info && !info.isFile())
        throw Object.assign(Error("private memo is not a regular file: " + file), { code: "EINVAL" });
      // The cache root may be an intentional alias; the private container itself
      // must not redirect writes outside that resolved root.
      if ((await realpath(directory)) !== directory)
        throw Object.assign(Error("redirected private memo directory"), { code: "EINVAL" });
      current();
      let known = connections.get(file);
      if (known && (!info || known.identity !== identity(info))) {
        forget(connections, file);
        known = undefined;
      }
      if (!known) {
        if (create && info) {
          await admitSemanticWrite(file, 65536);
          current();
        }
        let db;
        try {
          db = new DatabaseSync(file, { readOnly: !writable });
          db.exec(`PRAGMA busy_timeout=0; PRAGMA cache_size=-${CACHE_KIB};`);
          if (writable) db.exec("PRAGMA synchronous=NORMAL;");
          if (create) {
            // These are repairable cache entries. Like atomicWrite, publication
            // does not add a per-object fsync/power-loss durability requirement.
            if (initialize) initialize(db);
            else
              db.exec(
                "PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS prepared_memos (key TEXT PRIMARY KEY, result TEXT NOT NULL, value BLOB NOT NULL, publication TEXT NOT NULL) WITHOUT ROWID;",
              );
          }
          const physical = await lstat(file, { bigint: true });
          // No awaited operation occurs while a write transaction is open.
          // Recheck before admitting the connection after filesystem awaits.
          if (!physical.isFile())
            throw Object.assign(Error("private memo is not a regular file"), { code: "EINVAL" });
          current();
          known = { db, writable, identity: identity(physical) };
          const raced = connections.get(file);
          if (raced) {
            if (raced.identity === known.identity && (raced.writable || !writable)) {
              db.close();
              known = raced;
            } else forget(connections, file);
          }
          connections.set(file, known);
          while (connections.size > MAX_CONNECTIONS) forget(connections, connections.keys().next().value);
        } catch (error) {
          if (!connections.has(file) || connections.get(file)?.db !== db) db?.close();
          throw error;
        }
      } else if (writable && !known.writable) {
        forget(connections, file);
        continue;
      }
      connections.delete(file);
      connections.set(file, known);
      current();
      return operation(known, file);
    } catch (error) {
      if (error.code === "ENOENT" && !create) return undefined;
      if (busy(error)) {
        // Another worker's short synchronous transaction owns the lock. Yield
        // this event loop; never synchronously block a coordinator continuation.
        if (yielded) {
          if (retract) throw error;
          return unavailable;
        }
        yielded = true;
        await new Promise((resolve) => setImmediate(resolve));
        continue;
      }
      if (!create && !retract && uninitialized(error, table)) {
        if (file) forget(connections, file);
        // A concurrent first writer may have created the file before its
        // schema commit. This is a miss, not a disabled backend: after compute,
        // publish must still be allowed to initialize the writable table.
        return undefined;
      }
      if (corrupt(error)) {
        if (file) forget(connections, file);
        // A physically damaged optional database stays unavailable until normal
        // exclusive cache retirement. Existing loose node/CAS publication is
        // the recovery backend; do not rename a database beneath other writers.
        return unavailable;
      }
      throw error;
    }
  }
}

export function preparedRegionMemoStore(root) {
  return privateNodeMemoStore(root, "prepared-region-memos");
}
export function nativeMinimapLeafMemoStore(root) {
  return privateNodeMemoStore(root, "native-minimap-leaf-memos");
}
export function semanticQueryMemoStore(root) {
  return privateNodeMemoStore(root, "semantic-query-memos");
}
function privateNodeMemoStore(root, directoryName) {
  const state = scopes.getStore();
  // Main-thread/direct callers retain the original loose backend. Only an
  // owner with a real task/worker finalization boundary can retain SQLite FDs.
  if (!state) return null;
  if (!state.live) throw Error("private memo scope has finished");
  const locator = rootLocator(state, root);
  const tracked = (operation) => {
    const pending = operation();
    state.pending.add(pending);
    pending.then(
      () => state.pending.delete(pending),
      () => state.pending.delete(pending),
    );
    return pending;
  };
  return Object.freeze({
    async read(key, { beforePublish } = {}) {
      return tracked(() =>
        access(state, locator, directoryName, key, { beforePublish }, (entry) => {
          const row = (entry.select ??= entry.db.prepare(
            "SELECT result,value FROM prepared_memos WHERE key=?",
          )).get(key);
          if (!row) return undefined;
          const bytes =
            row.value instanceof Uint8Array
              ? Buffer.from(row.value.buffer, row.value.byteOffset, row.value.byteLength)
              : null;
          return {
            record: { version: 1, key, result: row.result },
            bytes: bytes && digest(bytes) === row.result ? bytes : null,
          };
        }),
      );
    },
    publish(key, encoded, { beforePublish } = {}) {
      return tracked(async () => {
        const bytes = Buffer.from(encoded),
          result = digest(bytes),
          publication = randomUUID();
        await admitSemanticWrite(
          path.join(root, directoryName, key[0] + ".sqlite"),
          3 * (Math.max(4096, bytes.length) + 256),
        );
        return access(state, locator, directoryName, key, { create: true, beforePublish }, (entry) => {
          const { db } = entry;
          let transaction = false;
          try {
            db.exec("BEGIN IMMEDIATE");
            transaction = true;
            // Every successful publisher claims its own nonce, including equal
            // bytes: an older cancelled publisher must not retract this success.
            (entry.insert ??= db.prepare(
              "INSERT INTO prepared_memos(key,result,value,publication) VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET result=excluded.result,value=excluded.value,publication=excluded.publication",
            )).run(key, result, bytes, publication);
            beforePublish?.();
            db.exec("COMMIT");
            transaction = false;
            return { result, key, publication };
          } finally {
            if (transaction) db.exec("ROLLBACK");
          }
        });
      });
    },
    async retract(receipt) {
      if (!receipt.publication) return;
      await tracked(() =>
        access(state, locator, directoryName, receipt.key, { writable: true, retract: true }, (entry) => {
          (entry.remove ??= entry.db.prepare(
            "DELETE FROM prepared_memos WHERE key=? AND result=? AND publication=?",
          )).run(receipt.key, receipt.result, receipt.publication);
        }),
      );
    },
  });
}

/** Required metadata reads also work without an enclosing worker scope. The
 * temporary owner closes after its operation; it never leaves an FD in a
 * retained ContentStore. Existing optional memo-head adapters stay unchanged. */
export async function accessPreparedUnitMetadata(root, key, options, operation) {
  const state = scopes.getStore();
  if (!state)
    return withPreparedMetadataScope(() => accessPreparedUnitMetadata(root, key, options, operation));
  if (!state.live) throw Error("private memo scope has finished");
  const locator = rootLocator(state, root);
  // Registration precedes the operation's first await, including write admission.
  const pending = Promise.resolve().then(async () => {
    options.beforePublish?.();
    if (options.admissionBytes !== undefined)
      await admitSemanticWrite(
        path.join(root, "prepared-unit-metadata", key[0] + ".sqlite"),
        options.admissionBytes,
      );
    return access(
      state,
      locator,
      "prepared-unit-metadata",
      key,
      { ...options, table: "prepared_unit_metadata" },
      operation,
    );
  });
  state.pending.add(pending);
  pending.then(
    () => state.pending.delete(pending),
    () => state.pending.delete(pending),
  );
  return pending;
}

/** A bulk metadata operation owns this fresh bounded FD scope even when its
 * caller has an ambient scope. All its connections close before returning.
 * This is an ownership boundary, not an artifact reader/maintenance lease. */
export async function withPreparedMetadataScope(operation) {
  const scope = createPreparedRegionMemoScope();
  let value, primary;
  try {
    value = await scope.run(operation);
  } catch (error) {
    primary = error;
  }
  try {
    await scope.close();
  } catch (error) {
    if (primary)
      throw new AggregateError([primary, error], "prepared metadata operation and cleanup failed", {
        cause: error,
      });
    throw error;
  }
  if (primary) throw primary;
  return value;
}
