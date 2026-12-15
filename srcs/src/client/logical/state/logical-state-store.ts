import { randomUUID } from "../../../shared/random-uuid.mjs";
import { LOGICAL_INLINE_BYTES, readInlineLogicalRange } from "../../../shared/logical/logical-range.mjs";
import { IndexTree, prepareIndexValue } from "../../../shared/search/index-tree.mjs";
import { portableIndexCodec } from "../../../shared/search/index-codec.mjs";
import { LOGICAL_ADDRESS_LIMITS } from "../../../shared/logical/logical-addresses.mjs";
import type { LogicalAddressIndex } from "../logical-addresses";
import { ByteCache } from "../../resources/byte-cache";
import { validDigestAsync } from "../../search/index/cache";
import type { LogicalRangeRef, LogicalRangePage } from "../logical-range";
import { logicalStateChanges, type LogicalStateChange } from "./logical-state-changes";

type StateRoot = LogicalAddressIndex["root"];
type StateSnapshot = { id: string; namespace: string; root: StateRoot | null; revision?: string };
type StateRangeOptions = { gte: string; lt?: string; after?: string; limit: number };
export type LogicalStateDraft = {
  changed: boolean;
  /** The prepared immutable radix root, before head publication. */
  view: LogicalStateView;
  read(keys: Iterable<string>, signal: AbortSignal): Promise<Map<string, unknown>>;
  changes(signal: AbortSignal): AsyncGenerator<LogicalStateChange>;
  range(
    options: StateRangeOptions,
    signal: AbortSignal,
  ): Promise<{
    entries: [string, unknown][];
    next: string | null;
  }>;
  commit(signal: AbortSignal): Promise<string>;
};
export type LogicalStateView = Pick<LogicalStateDraft, "read" | "range"> & {
  changes(previous: LogicalStateView | undefined, signal: AbortSignal): AsyncGenerator<LogicalStateChange>;
};
export type LogicalStateMutation = [string] | [string, unknown];
const viewRoots = new WeakMap<LogicalStateView, StateRoot | null>();
const pages = new ByteCache(2 * 1024 ** 2);
let database: Promise<IDBDatabase> | undefined;
addEventListener("pagehide", () => pages.clear());

// Reconstructible geometry has a separate bounded write-behind queue. User
// decisions still cross the durable transaction boundary before publication.
const derivedPages = new Map<string, Uint8Array>();
let derivedBytes = 0;
let derivedWrite: Promise<void> | undefined;
let derivedTimer: ReturnType<typeof setTimeout> | undefined;
const derivedBudget = 4 * 1024 ** 2;
export const logicalDerivedPagesDurable = () => derivedPages.size === 0;
export async function flushLogicalDerivedPages(): Promise<void> {
  if (derivedTimer !== undefined) {
    clearTimeout(derivedTimer);
    derivedTimer = undefined;
  }
  if (derivedWrite) {
    await derivedWrite;
    return flushLogicalDerivedPages();
  }
  if (!derivedPages.size) return;
  const batch = new Map(derivedPages);
  const operation = transaction<void>(["pages"], "readwrite", new AbortController().signal, (tx) => {
    for (const [digest, bytes] of batch) tx.objectStore("pages").put(bytes, digest);
  }).then(() => {
    for (const [digest, bytes] of batch) {
      if (derivedPages.get(digest) === bytes) {
        derivedPages.delete(digest);
        derivedBytes -= bytes.byteLength;
      }
      pages.set(digest, bytes);
    }
  });
  derivedWrite = operation;
  try {
    await operation;
  } finally {
    if (derivedWrite === operation) derivedWrite = undefined;
  }
}
function scheduleDerivedPages() {
  if (derivedTimer !== undefined) return;
  derivedTimer = setTimeout(() => {
    derivedTimer = undefined;
    void flushLogicalDerivedPages().catch((error) => console.warn("[reader geometry cache]", error));
  }, 10);
}

// A late close of an old connection must not evict its replacement.
function forgetDatabase(connection: Promise<IDBDatabase>) {
  if (database !== connection) return;
  database = undefined;
  pages.clear();
}

function openDatabase(): Promise<IDBDatabase> {
  if (database) return database;
  const pending = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("airi-logical-reader-state", 1);
    let settled = false;
    const fail = () => {
      if (settled) return;
      settled = true;
      database = undefined;
      reject((request.readyState === "done" ? request.error : null) ?? Error("阅读状态存储暂不可用"));
    };
    request.onupgradeneeded = () => {
      for (const name of ["pages", "heads", "snapshots"]) request.result.createObjectStore(name);
    };
    request.onerror = request.onblocked = fail;
    request.onsuccess = () => {
      if (settled) {
        request.result.close();
        return;
      }
      settled = true;
      const value = request.result;
      // WebKit can discard a connection while the reader remains mounted.
      value.onclose = () => forgetDatabase(pending);
      value.onversionchange = () => {
        value.close();
        forgetDatabase(pending);
      };
      resolve(value);
    };
  });
  database = pending;
  void pending.catch(() => {
    if (database === pending) database = undefined;
  });
  return pending;
}

async function transaction<T>(
  stores: string[],
  mode: IDBTransactionMode,
  signal: AbortSignal,
  run: (value: IDBTransaction, result: (value: T) => void) => void,
): Promise<T> {
  // Each durable producer writes its own dependency pages before its root.
  // Reconstructible geometry belongs to the independent write-behind queue;
  // saving a fold or component input must not drain unrelated map work.
  signal.throwIfAborted();
  const connection = openDatabase();
  const db = await connection;
  signal.throwIfAborted();
  let value: IDBTransaction;
  try {
    value = db.transaction(stores, mode);
  } catch (error) {
    // close can arrive after the first rejected transaction. Only retry
    // creation, before the producer has issued a single read or write.
    if (!(error instanceof DOMException && error.name === "InvalidStateError")) throw error;
    forgetDatabase(connection);
    const fresh = await openDatabase();
    signal.throwIfAborted();
    value = fresh.transaction(stores, mode);
  }
  return new Promise<T>((resolve, reject) => {
    let result: T;
    const abort = () => {
      // Commit is the cancellation boundary. Its completion event may still
      // be queued after the transaction has become non-abortable.
      try {
        value.abort();
      } catch {
        /* Already committed. */
      }
    };
    const cleanup = () => signal.removeEventListener("abort", abort);
    value.oncomplete = () => {
      cleanup();
      resolve(result);
    };
    value.onabort = () => {
      cleanup();
      reject(signal.aborted ? signal.reason : (value.error ?? Error("阅读状态未能保存")));
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      run(value, (next) => {
        result = next;
      });
    } catch (error) {
      value.abort();
      reject(error);
    }
  });
}

const record = <T>(store: string, key: string, signal: AbortSignal): Promise<T | undefined> =>
  transaction<T | undefined>([store], "readonly", signal, (transaction, result) => {
    const request = transaction.objectStore(store).get(key);
    request.onsuccess = () => result(request.result as T | undefined);
  });

async function readBytes(
  digest: string,
  signal: AbortSignal,
  published?: (digest: string) => Promise<Uint8Array>,
): Promise<Uint8Array> {
  signal.throwIfAborted();
  const known = derivedPages.get(digest) ?? pages.get(digest);
  if (known) return known;
  const bytes = await record<Uint8Array>("pages", digest, signal);
  if (!bytes && published) return published(digest);
  if (!bytes || !(await validDigestAsync(bytes, digest))) throw Error("阅读状态页缺失或摘要不符");
  signal.throwIfAborted();
  pages.set(digest, bytes);
  return bytes;
}
async function writeBytes(raw: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const bytes = portableIndexCodec.utf8(raw),
    digest = portableIndexCodec.digest(bytes);
  if (!pages.has(digest))
    await transaction<void>(["pages"], "readwrite", signal, (transaction) => {
      transaction.objectStore("pages").put(bytes, digest);
    });
  signal.throwIfAborted();
  pages.set(digest, bytes);
  return digest;
}

/** Private, disposable geometry pages share the reader's local CAS. Published
 * document pages still use the authenticated resource directory; this reader
 * accepts only its own explicit local references. */
export async function readLogicalStatePage<T>(
  ref: LogicalRangeRef,
  signal: AbortSignal,
): Promise<LogicalRangePage<T> | null> {
  signal.throwIfAborted();
  const inline = readInlineLogicalRange(ref, portableIndexCodec.digest);
  if (inline) return inline;
  if (!ref.file.startsWith("reader-state:")) return null;
  if (ref.file !== "reader-state:" + ref.digest) throw Error("本地阅读页地址不一致");
  return JSON.parse(portableIndexCodec.decode(await readBytes(ref.digest, signal)));
}
export async function writeLogicalStatePage<T>(
  page: LogicalRangePage<T>,
  signal: AbortSignal,
): Promise<LogicalRangeRef> {
  signal.throwIfAborted();
  const raw = JSON.stringify(page);
  if (portableIndexCodec.utf8(raw).byteLength <= LOGICAL_INLINE_BYTES) {
    const wire = portableIndexCodec.canonical(page)!,
      digest = portableIndexCodec.digest(wire);
    return {
      file: "logical-inline:" + digest,
      digest,
      count: page.count,
      extent: page.extent,
      inline: JSON.parse(wire),
    };
  }
  const digest = await writeBytes(raw, signal);
  return { file: "reader-state:" + digest, digest, count: page.count, extent: page.extent };
}

/** One producer may stage immutable pages before returning its completed
 * root. References retain the ordinary CAS grammar; finish the bounded writes
 * with flush before exposing any such root to another reader. */
export class LogicalStatePageWriter {
  private pending = new Map<string, Uint8Array>();
  private pendingBytes = 0;
  private writing: Promise<void> = Promise.resolve();

  readonly write = async <T>(page: LogicalRangePage<T>, signal: AbortSignal): Promise<LogicalRangeRef> => {
    signal.throwIfAborted();
    const bytes = portableIndexCodec.utf8(JSON.stringify(page)),
      digest = portableIndexCodec.digest(bytes);
    if (bytes.byteLength <= LOGICAL_INLINE_BYTES) {
      const wire = portableIndexCodec.canonical(page)!,
        inlineDigest = portableIndexCodec.digest(wire);
      return {
        file: "logical-inline:" + inlineDigest,
        digest: inlineDigest,
        count: page.count,
        extent: page.extent,
        inline: JSON.parse(wire),
      };
    }
    if (!pages.has(digest) && !this.pending.has(digest)) {
      if (this.pendingBytes + bytes.byteLength > 65536) await this.flush(signal);
      this.pending.set(digest, bytes);
      this.pendingBytes += bytes.byteLength;
      if (this.pending.size >= 64 || this.pendingBytes >= 65536) await this.flush(signal);
    }
    return { file: "reader-state:" + digest, digest, count: page.count, extent: page.extent };
  };

  flush(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (!this.pending.size) return this.writing;
    const rows = this.pending;
    this.pending = new Map();
    this.pendingBytes = 0;
    const job = this.writing.then(async () => {
      await transaction<void>(["pages"], "readwrite", signal, (transaction) => {
        const store = transaction.objectStore("pages");
        for (const [digest, bytes] of rows) store.put(bytes, digest);
      });
      signal.throwIfAborted();
      // Only committed bytes enter the shared cache. A cancelled transaction
      // must never leave a readable reference to an unwritten staged page.
      for (const [digest, bytes] of rows) pages.set(digest, bytes);
    });
    this.writing = job;
    return job;
  }
}

/** A producer's temporary sorted records share the local store, but never a
 * CAS address. Array keys cannot collide with digest strings. Each build has
 * its own namespace, bounded write/read batches and explicit release, including
 * cancellation; concurrent tabs cannot delete one another's working records. */
export class LogicalStateSpool<T> {
  private prefix: string[];
  private ordinal = 0;
  private spilled = false;
  private pending: { key: IDBValidKey[]; value: T }[] = [];
  constructor(owner?: string) {
    const identity = randomUUID();
    this.prefix = owner ? [owner, "spool", identity] : ["staging:" + identity];
  }
  private range(after?: IDBValidKey): IDBKeyRange {
    return IDBKeyRange.bound(after ?? this.prefix, [...this.prefix, []], after !== undefined);
  }
  async append(order: number, value: T, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    this.pending.push({ key: [...this.prefix, order, this.ordinal++], value });
    if (this.pending.length === 64) await this.flush(signal);
  }
  private async flush(signal: AbortSignal): Promise<void> {
    if (!this.pending.length) return;
    const rows = this.pending;
    this.spilled = true;
    await transaction<void>(["pages"], "readwrite", signal, (transaction) => {
      const store = transaction.objectStore("pages");
      for (const row of rows) store.put(row, row.key);
    });
    this.pending = [];
  }
  async *values(signal: AbortSignal): AsyncGenerator<T> {
    if (!this.spilled) {
      // Small complete components never need an external sorting workspace.
      // The existing bounded spill path remains available to larger scenes.
      const rows = [...this.pending].sort(
        (a, b) => Number(a.key.at(-2)) - Number(b.key.at(-2)) || Number(a.key.at(-1)) - Number(b.key.at(-1)),
      );
      for (const row of rows) {
        signal.throwIfAborted();
        yield row.value;
      }
      return;
    }
    await this.flush(signal);
    let after: IDBValidKey | undefined;
    for (;;) {
      const rows = await transaction<{ key: IDBValidKey; value: T }[]>(
        ["pages"],
        "readonly",
        signal,
        (transaction, result) => {
          const request = transaction.objectStore("pages").getAll(this.range(after), 64);
          request.onsuccess = () => result(request.result);
        },
      );
      for (const row of rows) {
        signal.throwIfAborted();
        yield row.value;
      }
      if (rows.length < 64) return;
      after = rows.at(-1)!.key;
    }
  }
  async release(): Promise<void> {
    this.pending = [];
    if (!this.spilled) return;
    await transaction<void>(["pages"], "readwrite", new AbortController().signal, (transaction) => {
      transaction.objectStore("pages").delete(this.range());
    });
  }
}

type WorkKey = readonly (string | number)[];
export type LogicalWorkspaceRecord = { key: WorkKey; value: unknown };
type WorkRow = { key: IDBValidKey[]; value: unknown; bytes: number };

/** Mutable records belong only to one cold producer, before its immutable
 * roots are published. The owning page may pass this namespace to its Worker;
 * only fixed batches and active index paths need remain in either realm.
 * Array keys keep these records separate from canonical digest addresses. */
export class LogicalStateWorkspace {
  private pending = new Map<string, WorkRow>();
  private pendingBytes = 0;
  private writing: Promise<void> = Promise.resolve();
  private resident: boolean;
  private readonly memoryBytes: number;
  constructor(
    readonly namespace = "staging-work:" + randomUUID(),
    options: { memoryBytes?: number; records?: LogicalWorkspaceRecord[] } = {},
  ) {
    this.memoryBytes = options.memoryBytes ?? 0;
    this.resident = this.memoryBytes > 0;
    for (const row of options.records ?? []) {
      const id = JSON.stringify(row.key);
      const bytes = (id.length + JSON.stringify(row.value).length) * 2 + 64;
      this.pending.set(id, { key: [namespace, ...row.key], value: row.value, bytes });
      this.pendingBytes += bytes;
    }
  }

  /** Small component inputs cross the worker boundary as one owned batch.
   * Large inputs keep the same namespace protocol and spill automatically. */
  snapshot(): LogicalWorkspaceRecord[] | null {
    return this.resident
      ? [...this.pending.values()].map((row) => ({
          key: row.key.slice(1) as WorkKey,
          value: row.value,
        }))
      : null;
  }

  private range(prefix: WorkKey, after?: IDBValidKey): IDBKeyRange {
    return IDBKeyRange.bound(
      after ?? [this.namespace, ...prefix],
      [this.namespace, ...prefix, []],
      after !== undefined,
    );
  }

  async put(key: WorkKey, value: unknown, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const id = JSON.stringify(key),
      bytes = (id.length + JSON.stringify(value).length) * 2 + 64;
    const prior = this.pending.get(id);
    if (prior) this.pendingBytes -= prior.bytes;
    this.pending.set(id, { key: [this.namespace, ...key], value, bytes });
    this.pendingBytes += bytes;
    if (this.resident && this.pendingBytes <= this.memoryBytes) return;
    this.resident = false;
    if (this.pending.size >= 64 || this.pendingBytes >= 65536) await this.flush(signal);
  }

  flush(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.resident || !this.pending.size) return this.writing;
    const rows = [...this.pending.values()];
    this.pending = new Map();
    this.pendingBytes = 0;
    const job = this.writing.then(() =>
      transaction<void>(["pages"], "readwrite", signal, (transaction) => {
        const store = transaction.objectStore("pages");
        for (const row of rows) store.put({ key: row.key, value: row.value }, row.key);
      }),
    );
    this.writing = job;
    return job;
  }

  async readMany<T>(keys: WorkKey[], signal: AbortSignal): Promise<(T | undefined)[]> {
    await this.writing;
    signal.throwIfAborted();
    const output: (T | undefined)[] = [],
      missing: { key: WorkKey; ordinal: number }[] = [];
    keys.forEach((key, ordinal) => {
      const known = this.pending.get(JSON.stringify(key));
      if (known) output[ordinal] = known.value as T;
      else missing.push({ key, ordinal });
    });
    // The producer often consumes a just-written bounded frame. No disk
    // request is needed when the entire read is still in its pending batch.
    if (this.resident || !missing.length) return output;
    await transaction<void>(["pages"], "readonly", signal, (transaction) => {
      const store = transaction.objectStore("pages");
      missing.forEach(({ key, ordinal }) => {
        const request = store.get([this.namespace, ...key]);
        request.onsuccess = () => (output[ordinal] = request.result?.value as T | undefined);
      });
    });
    return output;
  }

  async read<T>(key: WorkKey, signal: AbortSignal): Promise<T | undefined> {
    return (await this.readMany<T>([key], signal))[0];
  }

  async *entries<T>(prefix: WorkKey, signal: AbortSignal): AsyncGenerator<{ key: WorkKey; value: T }> {
    await this.flush(signal);
    if (this.resident) {
      const range = this.range(prefix);
      const rows = [...this.pending.values()]
        .filter((row) => range.includes(row.key))
        .sort((left, right) => indexedDB.cmp(left.key, right.key));
      for (const row of rows) {
        signal.throwIfAborted();
        yield { key: row.key.slice(1) as WorkKey, value: row.value as T };
      }
      return;
    }
    let after: IDBValidKey | undefined;
    for (;;) {
      const rows = await transaction<{ key: IDBValidKey[]; value: T }[]>(
        ["pages"],
        "readonly",
        signal,
        (transaction, result) => {
          const request = transaction.objectStore("pages").getAll(this.range(prefix, after), 64);
          request.onsuccess = () => result(request.result);
        },
      );
      for (const row of rows) {
        signal.throwIfAborted();
        yield { key: row.key.slice(1) as WorkKey, value: row.value };
      }
      if (rows.length < 64) return;
      after = rows.at(-1)!.key;
    }
  }

  async release(): Promise<void> {
    this.pending.clear();
    this.pendingBytes = 0;
    await this.writing.catch(() => {});
    await transaction<void>(["pages"], "readwrite", new AbortController().signal, (transaction) => {
      transaction.objectStore("pages").delete(this.range([]));
    });
  }
}

/** One geometry edit can replace several dependent CAS pages. Build those
 * pages privately, then make the complete set durable in one IDB transaction;
 * awaiting a separate disk transaction for every tree node serializes layout
 * preparation on storage latency. The caller publishes its root after return. */
export async function withLogicalStatePages<T>(
  signal: AbortSignal,
  run: (pages: {
    read<U>(ref: LogicalRangeRef): Promise<LogicalRangePage<U> | null>;
    write<U>(page: LogicalRangePage<U>): Promise<LogicalRangeRef>;
  }) => Promise<T>,
  options: { derived?: boolean } = {},
): Promise<T> {
  const pending = new Map<string, Uint8Array>();
  let pendingBytes = 0;
  const stageDerived = async () => {
    while (derivedPages.size && derivedBytes + pendingBytes > derivedBudget) await flushLogicalDerivedPages();
    signal.throwIfAborted();
    if (pendingBytes > derivedBudget) {
      await transaction<void>(["pages"], "readwrite", signal, (tx) => {
        for (const [digest, bytes] of pending) tx.objectStore("pages").put(bytes, digest);
      });
      for (const [digest, bytes] of pending) pages.set(digest, bytes);
    } else {
      for (const [digest, bytes] of pending)
        if (!derivedPages.has(digest)) {
          derivedPages.set(digest, bytes);
          derivedBytes += bytes.byteLength;
        }
      scheduleDerivedPages();
    }
    pending.clear();
    pendingBytes = 0;
  };
  try {
    const value = await run({
      read: async <U>(ref: LogicalRangeRef) => {
        signal.throwIfAborted();
        if (!ref.file.startsWith("reader-state:")) return null;
        if (ref.file !== "reader-state:" + ref.digest) throw Error("本地阅读页地址不一致");
        const bytes = pending.get(ref.digest);
        return bytes ? (JSON.parse(portableIndexCodec.decode(bytes)) as LogicalRangePage<U>) : null;
      },
      write: async <U>(page: LogicalRangePage<U>) => {
        signal.throwIfAborted();
        const bytes = portableIndexCodec.utf8(JSON.stringify(page)),
          digest = portableIndexCodec.digest(bytes);
        if (!pages.has(digest) && (!options.derived || !derivedPages.has(digest)) && !pending.has(digest)) {
          pending.set(digest, bytes);
          pendingBytes += bytes.byteLength;
          if (options.derived && pendingBytes >= 65536) await stageDerived();
        }
        return { file: "reader-state:" + digest, digest, count: page.count, extent: page.extent };
      },
    });
    signal.throwIfAborted();
    if (options.derived) {
      await stageDerived();
      return value;
    }
    if (pending.size)
      await transaction<void>(["pages"], "readwrite", signal, (transaction) => {
        const store = transaction.objectStore("pages");
        for (const [digest, bytes] of pending) store.put(bytes, digest);
      });
    signal.throwIfAborted();
    for (const [digest, bytes] of pending) pages.set(digest, bytes);
    return value;
  } finally {
    pending.clear();
  }
}

/** Disposable component indexes share the reader CAS and authenticated radix
 * grammar. Their immutable roots need no mutable reading-state head. */
export function logicalStateIndex(signal: AbortSignal, published?: (digest: string) => Promise<Uint8Array>) {
  return new IndexTree(
    {
      get: (digest: string) => readBytes(digest, signal, published),
      put: (raw: string) => writeBytes(raw, signal),
    },
    LOGICAL_ADDRESS_LIMITS,
  );
}

/** Prepare one bounded radix mutation with read-your-writes, then persist its
 * dependent pages together. The returned root never names a partial write. */
export async function withLogicalStateIndex<T>(
  signal: AbortSignal,
  run: (tree: IndexTree) => Promise<T>,
  published?: (digest: string) => Promise<Uint8Array>,
): Promise<T> {
  const pending = new Map<string, Uint8Array>();
  try {
    const tree = new IndexTree(
      {
        get: async (digest: string) => pending.get(digest) ?? readBytes(digest, signal, published),
        put: async (raw: string) => {
          signal.throwIfAborted();
          const bytes = portableIndexCodec.utf8(raw),
            digest = portableIndexCodec.digest(bytes);
          if (!pages.has(digest)) pending.set(digest, bytes);
          return digest;
        },
      },
      LOGICAL_ADDRESS_LIMITS,
    );
    const value = await run(tree);
    signal.throwIfAborted();
    if (pending.size)
      await transaction<void>(["pages"], "readwrite", signal, (transaction) => {
        const store = transaction.objectStore("pages");
        for (const [digest, bytes] of pending) store.put(bytes, digest);
      });
    signal.throwIfAborted();
    for (const [digest, bytes] of pending) pages.set(digest, bytes);
    return value;
  } finally {
    pending.clear();
  }
}

/** Local logical state uses the same immutable radix pages as document
 * addresses. A snapshot is one root, never a serialized table of every fold,
 * graph view or inspection decision. Each namespace owns its own head; root
 * publication is atomic and concurrent writers retry against the latest root.
 * The UI must commit its state change only after edit/remove has completed. */
export class LogicalStateStore {
  private namespace: string;
  private knownSnapshot?: StateSnapshot;
  private currentHead?: StateSnapshot;
  private publications: Promise<unknown> = Promise.resolve();
  private readonly memoryHead: boolean;
  constructor(namespace: string, { head }: { head?: "memory" } = {}) {
    this.namespace = portableIndexCodec.digest(namespace);
    this.memoryHead = head === "memory";
  }
  /** Synchronous identity is available only for a private in-memory head.
   * Durable namespaces may be edited by another owner and need a fresh read. */
  headIdentity(): string | null | undefined {
    return this.memoryHead ? (this.currentHead?.root?.ref ?? null) : undefined;
  }
  private async snapshot(
    value: string | null | undefined,
    signal: AbortSignal,
  ): Promise<StateSnapshot | undefined> {
    signal.throwIfAborted();
    if (value === null) return;
    if (value === undefined && this.memoryHead) return this.currentHead;
    if (value !== undefined && this.knownSnapshot?.id === value) return this.knownSnapshot;
    const current = await record<StateSnapshot>(
      value === undefined ? "heads" : "snapshots",
      value ?? this.namespace,
      signal,
    );
    if (current && current.namespace !== this.namespace) throw Error("阅读状态属于其他工作区");
    if (value !== undefined && !current) throw Error("阅读状态快照缺失");
    this.knownSnapshot = current;
    return current;
  }
  private tree(signal: AbortSignal) {
    return logicalStateIndex(signal);
  }
  private async applyBatch(
    root: StateRoot | null,
    changes: ([string] | [string, object])[],
    signal: AbortSignal,
  ): Promise<StateRoot | null> {
    return withLogicalStateIndex(signal, async (tree) => (await tree.apply(root, changes)).root);
  }

  async reference(signal: AbortSignal): Promise<string | null> {
    return (await this.readSnapshot(signal)).reference;
  }
  async readSnapshot(
    signal: AbortSignal,
    reference?: string | null,
  ): Promise<{ reference: string | null; empty: boolean }> {
    const current = await this.snapshot(reference, signal);
    return { reference: current?.id ?? null, empty: !current?.root };
  }
  /** History checkout forks an immutable snapshot into this tab's head. A
   * second Agent can read the same starting root without sharing future edits. */
  async adopt(reference: string | null, namespace: string, signal: AbortSignal): Promise<string> {
    const source = reference ? await record<StateSnapshot>("snapshots", reference, signal) : undefined;
    if (reference && (!source || source.namespace !== portableIndexCodec.digest(namespace)))
      throw Error("阅读状态分支与历史快照不一致");
    for (;;) {
      signal.throwIfAborted();
      const before = await this.snapshot(undefined, signal);
      const id = await this.publish(source?.root ?? null, before, signal);
      if (id) return id;
    }
  }
  async read(
    keys: Iterable<string>,
    signal: AbortSignal,
    snapshot?: string | null,
  ): Promise<Map<string, unknown>> {
    const current = await this.snapshot(snapshot, signal);
    return this.tree(signal).getMany(current?.root ?? null, keys);
  }
  /** Capture one immutable root for a reader operation. Repeated range/text
   * reads do not re-open the mutable head or adopt a different fold version. */
  async view(signal: AbortSignal, snapshot?: string | null): Promise<LogicalStateView> {
    const current = await this.snapshot(snapshot, signal),
      root = current?.root ?? null;
    return this.immutableView(root);
  }
  private immutableView(root: StateRoot | null): LogicalStateView {
    const view: LogicalStateView = {
      read: (keys, signal) => this.tree(signal).getMany(root, keys),
      range: (options, signal) => this.tree(signal).range(root, options),
      changes: (previous, signal) => {
        if (previous && !viewRoots.has(previous)) throw Error("阅读状态比较缺少原快照");
        return logicalStateChanges(
          previous ? viewRoots.get(previous)! : null,
          root,
          (digest) => readBytes(digest, signal),
          signal,
        );
      },
    };
    viewRoots.set(view, root);
    return view;
  }
  async range(options: StateRangeOptions, signal: AbortSignal, snapshot?: string | null) {
    const current = await this.snapshot(snapshot, signal);
    return this.tree(signal).range(current?.root ?? null, options);
  }
  /** History can prepare a different immutable root without changing this
   * tab's head. Its visible geometry and body join the eventual commit. */
  async prepareAdoption(
    reference: string | null,
    namespace: string,
    signal: AbortSignal,
    changes: Iterable<LogicalStateMutation> = [],
  ): Promise<LogicalStateDraft> {
    const source = reference ? await record<StateSnapshot>("snapshots", reference, signal) : undefined;
    if (reference && (!source || source.namespace !== portableIndexCodec.digest(namespace)))
      throw Error("阅读状态分支与历史快照不一致");
    const before = await this.snapshot(undefined, signal),
      root = await this.applyChanges(source?.root ?? null, changes, signal);
    return this.draft(root, before);
  }
  /** A bulk interaction publishes one head. Intermediate radix pages are
   * durable but private; preparation can read them without exposing partial
   * fold/filter state to the live document. */
  async prepare(
    changes: AsyncIterable<LogicalStateMutation> | Iterable<LogicalStateMutation>,
    signal: AbortSignal,
    reference?: string | null,
  ): Promise<LogicalStateDraft> {
    // Capture the current revision before preparing a draft, even if the
    // requested immutable value was also reached by an earlier interaction.
    const head = await this.snapshot(undefined, signal),
      before =
        reference === undefined || reference === head?.id ? head : await this.snapshot(reference, signal),
      root = await this.applyChanges(before?.root ?? null, changes, signal);
    return this.draft(root, before);
  }
  private async applyChanges(
    root: StateRoot | null,
    changes: AsyncIterable<LogicalStateMutation> | Iterable<LogicalStateMutation>,
    signal: AbortSignal,
  ): Promise<StateRoot | null> {
    let batch: ([string] | [string, object])[] = [];
    for await (const change of changes) {
      signal.throwIfAborted();
      batch.push(change.length === 1 ? [change[0]] : [change[0], prepareIndexValue(change[1])]);
      if (batch.length < 64) continue;
      root = await this.applyBatch(root, batch, signal);
      batch = [];
    }
    if (batch.length) root = await this.applyBatch(root, batch, signal);
    return root;
  }
  private draft(prepared: StateRoot | null, before: StateSnapshot | undefined): LogicalStateDraft {
    return {
      changed: prepared?.ref !== before?.root?.ref,
      view: this.immutableView(prepared),
      read: (keys, signal) => this.tree(signal).getMany(prepared, keys),
      changes: (signal) =>
        logicalStateChanges(before?.root ?? null, prepared, (digest) => readBytes(digest, signal), signal),
      range: (options, signal) => this.tree(signal).range(prepared, options),
      commit: async (signal) => {
        signal.throwIfAborted();
        const id = await this.publish(prepared, before, signal);
        if (!id) throw new DOMException("阅读状态已被另一项操作修改", "AbortError");
        return id;
      },
    };
  }
  private async publish(
    root: StateRoot | null,
    previous: StateSnapshot | undefined,
    signal: AbortSignal,
  ): Promise<string | null> {
    // History names immutable contents. Writers compare the mutable head's
    // revision so an A → B → A cycle still invalidates drafts based on the
    // first A. Legacy heads used a unique id for both purposes.
    const id = portableIndexCodec.keyOf("logical-state-snapshot/1", this.namespace, root),
      current: StateSnapshot = { id, namespace: this.namespace, root },
      head = { ...current, revision: randomUUID() },
      matches = (value?: StateSnapshot) =>
        value?.id === previous?.id && value?.revision === previous?.revision;
    if (this.memoryHead) {
      // A native reader has one private namespace per document instance.
      // Persist immutable snapshots for history, without leaving one durable
      // mutable head behind for every reload or closed Agent tab. Serialize
      // publication through durability; preparing two drafts is still allowed,
      // but the second commit must observe the first one's changed head.
      const publish = async () => {
        signal.throwIfAborted();
        if (!matches(this.currentHead)) return null;
        await transaction<void>(["snapshots"], "readwrite", signal, (transaction) => {
          transaction.objectStore("snapshots").put(current, id);
        });
        this.currentHead = this.knownSnapshot = head;
        return id;
      };
      const pending = this.publications.then(publish, publish);
      this.publications = pending.then(
        () => {},
        () => {},
      );
      return pending;
    }
    const published = await transaction<boolean>(
      ["heads", "snapshots"],
      "readwrite",
      signal,
      (transaction, result) => {
        const heads = transaction.objectStore("heads"),
          read = heads.get(this.namespace);
        read.onsuccess = () => {
          if (!matches(read.result)) {
            result(false);
            return;
          }
          transaction.objectStore("snapshots").put(current, id);
          heads.put(head, this.namespace);
          result(true);
        };
      },
    );
    if (published) this.knownSnapshot = head;
    return published ? id : null;
  }
  private async apply(mutation: [string] | [string, object], signal: AbortSignal): Promise<string> {
    for (;;) {
      signal.throwIfAborted();
      const before = await this.snapshot(undefined, signal),
        root = await this.applyBatch(before?.root ?? null, [mutation], signal),
        id = await this.publish(root, before, signal);
      if (id) return id;
    }
  }
  edit(key: string, value: unknown, signal: AbortSignal): Promise<string> {
    return this.apply([key, prepareIndexValue(value)], signal);
  }
  remove(key: string, signal: AbortSignal): Promise<string> {
    return this.apply([key], signal);
  }
}
