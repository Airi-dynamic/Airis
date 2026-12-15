import { ResourceFailure, reportResourceFailure } from "../../resources/resource-failure";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import { PUBLIC_CONFIG } from "../../../shared/public-config";
let database: Promise<IDBDatabase | null> | undefined;
let pressure: { limit: number; until: number } | undefined;
const accessKey = (key: IDBValidKey) => "at:" + String(key);
const touches = new Map<string, number>();
let touchScheduled = false;
function touch(database: IDBDatabase, key: string): void {
  touches.set(key, Date.now());
  if (touchScheduled) return;
  touchScheduled = true;
  const flush = () => {
    touchScheduled = false;
    const pending = [...touches];
    touches.clear();
    try {
      // Check existence atomically with the small access record. An eviction
      // between the original read and this task must not leave orphan metadata.
      const tx = database.transaction(["assets", "stats"], "readwrite"),
        assets = tx.objectStore("assets"),
        stats = tx.objectStore("stats");
      for (const [key, at] of pending) {
        const exists = assets.getKey(key);
        exists.onsuccess = () => {
          if (exists.result === undefined) return;
          const previous = stats.get(accessKey(key));
          previous.onsuccess = () => {
            if (typeof previous.result !== "number" || previous.result < at) stats.put(at, accessKey(key));
          };
        };
      }
    } catch {
      /* cache recency is best effort */
    }
  };
  const scheduler = (
    globalThis as typeof globalThis & {
      scheduler?: {
        postTask?: (callback: () => void, options: { priority: "background" }) => Promise<void>;
      };
    }
  ).scheduler;
  try {
    if (scheduler?.postTask) void scheduler.postTask(flush, { priority: "background" }).catch(() => flush());
    else setTimeout(flush, 0);
  } catch {
    setTimeout(flush, 0);
  }
}
function db(): Promise<IDBDatabase | null> {
  if (database) return database;
  const pending = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open("airi-search-v5", 1);
      // Stop waiting on the interactive path. A slow open can still supply
      // the next read, without one more open request for every shard.
      const timer = setTimeout(() => resolve(null), 250);
      req.onupgradeneeded = () => {
        req.result.createObjectStore("assets").createIndex("at", "at");
        req.result.createObjectStore("stats");
      };
      req.onsuccess = () => {
        clearTimeout(timer);
        const value = req.result;
        const live = (database = Promise.resolve(value));
        const forget = () => {
          if (database !== live) return;
          pressure = undefined;
          database = undefined;
        };
        value.onclose = forget;
        value.onversionchange = () => {
          value.close();
          forget();
        };
        resolve(value);
      };
      req.onblocked = () => resolve(null);
      req.onerror = () => {
        clearTimeout(timer);
        resolve(null);
        // Avoid a burst of failed opens on origins with storage disabled.
        setTimeout(() => {
          if (database === pending) database = undefined;
        }, 1000);
      };
    } catch {
      resolve(null);
    }
  });
  database = pending;
  return pending;
}
async function read(key: string): Promise<Uint8Array | undefined> {
  const database = await db();
  if (!database) return;
  return new Promise((resolve) => {
    try {
      const timer = setTimeout(() => resolve(undefined), 250);
      const store = database.transaction("assets", "readonly").objectStore("assets"),
        req = store.get(key);
      req.onsuccess = () => {
        clearTimeout(timer);
        const value = req.result;
        resolve(value?.bytes);
        if (value) touch(database, key);
      };
      req.onerror = () => {
        clearTimeout(timer);
        resolve(undefined);
      };
    } catch {
      resolve(undefined);
    }
  });
}
async function write(key: string, bytes: Uint8Array) {
  if (pressure && pressure.until > Date.now() && bytes.byteLength > pressure.limit) return;
  const database = await db();
  if (!database || bytes.byteLength > PUBLIC_CONFIG.reader.search.persistentBytes) return;
  storeResource(database, key, bytes);
}
function storeResource(database: IDBDatabase, key: string, bytes: Uint8Array) {
  try {
    const tx = database.transaction(["assets", "stats"], "readwrite");
    const assets = tx.objectStore("assets"),
      stats = tx.objectStore("stats"),
      old = assets.get(key);
    old.onsuccess = () => {
      const total = stats.get("bytes");
      total.onsuccess = () => {
        if (pressure && pressure.until <= Date.now()) pressure = undefined;
        const budget = pressure?.limit ?? PUBLIC_CONFIG.reader.search.persistentBytes;
        if (bytes.byteLength > budget) return;
        const previous = total.result ?? 0;
        tx.onabort = () => {
          if (tx.error?.name !== "QuotaExceededError") return;
          if (pressure) {
            // Browsers can reject even a transaction with a smaller final
            // size. Avoid rescanning the same victims for every queued shard.
            pressure.limit = 0;
            return;
          }
          // Share a reduced working set across queued writes, then probe
          // normally again. A retry commits its evictions and insert together
          // or leaves the old offline cache intact. Never evict reader state.
          const limit = Math.floor(previous * 0.8);
          pressure = { limit, until: Date.now() + 60_000 };
          if (limit >= bytes.byteLength) storeResource(database, key, bytes);
        };
        let size = previous - (old.result?.size ?? 0) + bytes.byteLength;
        assets.put({ bytes, size: bytes.byteLength, at: Date.now() }, key);
        stats.delete(accessKey(key));
        stats.put(size, "bytes");
        if (size <= budget) return;
        const cursor = assets.index("at").openCursor();
        cursor.onsuccess = () => {
          const entry = cursor.result;
          if (!entry || size <= budget) {
            stats.put(size, "bytes");
            return;
          }
          const accessed = stats.get(accessKey(entry.primaryKey));
          accessed.onsuccess = () => {
            const at = accessed.result;
            stats.delete(accessKey(entry.primaryKey));
            if (typeof at === "number" && at > entry.value.at) {
              // Promote a recently read entry only when eviction actually needs
              // its ordering. Ordinary cache hits never rewrite payload bytes.
              entry.update({ ...entry.value, at });
            } else {
              size -= entry.value.size;
              entry.delete();
            }
            entry.continue();
          };
        };
      };
    };
  } catch {
    /* unavailable storage must not affect matching */
  }
}
export function validDigest(bytes: Uint8Array, digest: string): boolean {
  // Portable fallback, including contexts without native Web Crypto.
  return !digest || bytesToHex(sha256(bytes)) === digest;
}
export async function validDigestAsync(bytes: Uint8Array, digest: string): Promise<boolean> {
  if (!digest) return true;
  // Native hashing avoids a long JavaScript task for multi-MiB external seeds.
  // Non-secure HTTP / restricted browsers keep exactly the same SHA-256 contract.
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    try {
      const input =
        bytes.buffer instanceof ArrayBuffer
          ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
          : new Uint8Array(bytes);
      return bytesToHex(new Uint8Array(await subtle.digest("SHA-256", input))) === digest;
    } catch {
      /* unavailable native implementation: use the portable verifier */
    }
  }
  return validDigest(bytes, digest);
}
/** 一次取回加校验。内容寻址的资源不会变，所以正常路径走 force-cache 免掉每次重验证。 */
export type ResourcePhaseObserver = (phase: string) => void;
const ignorePhase: ResourcePhaseObserver = () => {};
// WebKit can issue a second GET for a fetch preload, even for immutable
// resources. Hand the original response to the existing authenticated read.
const page = globalThis as typeof globalThis & {
  __airiArticlePreload?: { url: string; controller: AbortController; response: Promise<Response | null> };
};
async function fetchBytes(
  url: string,
  digest: string,
  signal: AbortSignal,
  cache: RequestCache,
  observe: ResourcePhaseObserver,
): Promise<Uint8Array> {
  observe(`fetch:${cache}`);
  const early = page.__airiArticlePreload;
  let response: Response;
  if (cache === "force-cache" && early?.url === url) {
    delete page.__airiArticlePreload;
    signal.addEventListener("abort", () => early.controller.abort(), { once: true });
    signal.throwIfAborted();
    const result = await early.response;
    if (!result) throw Error("正文资源预读失败");
    response = result;
  } else response = await fetch(url, { signal, cache });
  if (!response.ok) {
    if (response.status === 404 || response.status === 410)
      throw new ResourceFailure(`索引读取失败 (${response.status})`, "missing", url);
    throw new Error(`索引读取失败 (${response.status})`);
  }
  observe(`body:${cache}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  observe(`integrity:${cache}`);
  if (!(await validDigestAsync(bytes, digest)))
    throw new ResourceFailure("索引资源校验失败，可重试", "integrity", url);
  signal.throwIfAborted();
  return bytes;
}
export async function cachedBytes(
  url: string,
  digest: string,
  signal: AbortSignal,
  observe: ResourcePhaseObserver = ignorePhase,
  parallel = false,
): Promise<Uint8Array> {
  observe("cache-read");
  // The authenticated stored bytes have one identity across relocated files
  // and development generations. Old URL-keyed rows age out under the same LRU.
  const key = /^[a-f0-9]{64}$/u.test(digest) ? `sha256:${digest}` : `${url}#${digest}`;
  const stored = (async () => {
    const cached = await read(key);
    signal.throwIfAborted();
    observe("cache-integrity");
    if (cached instanceof Uint8Array && (await validDigestAsync(cached, digest))) {
      signal.throwIfAborted();
      return cached;
    }
    return undefined;
  })();
  const network = async (requestSignal: AbortSignal) => {
    const cache: RequestCache = digest ? "force-cache" : "no-cache";
    let bytes: Uint8Array;
    try {
      bytes = await fetchBytes(url, digest, requestSignal, cache, observe);
    } catch {
      requestSignal.throwIfAborted();
      /* force-cache 也吃失败：浏览器对 404/5xx 做负缓存，网关抖一次之后，读者再点
         重试拿到的还是那张缓存里的失败，于是「可重试」变成「必须刷新」。失败之后
         用 cache:"reload" 再取一次，把上一次的失败从缓存里顶掉。 */
      bytes = await fetchBytes(url, digest, requestSignal, "reload", observe);
    }
    // A fast HTTP-cache read need not rewrite the same persistent payload.
    // Storage completion is independent of the interactive subscriber.
    if (digest)
      void stored
        .then((existing) => {
          if (!existing) return write(key, bytes);
        })
        .catch(() => {});
    return bytes;
  };
  if (!parallel) {
    const cached = await stored;
    if (cached) return cached;
    try {
      return await network(signal);
    } catch (error) {
      signal.throwIfAborted();
      reportResourceFailure(error);
      throw error;
    }
  }
  // Boot must not serialize a usable immutable HTTP resource behind a stalled
  // IndexedDB open/read. A cache hit still works offline and cancels HTTP work;
  // neither channel can win before its original digest has been authenticated.
  const controller = new AbortController();
  const requestSignal = AbortSignal.any([signal, controller.signal]);
  let networkFailure: unknown;
  const fetched = network(requestSignal).catch((error) => {
    networkFailure = error;
    throw error;
  });
  const cacheMiss = Symbol("persistent cache miss");
  try {
    return await Promise.any([stored.then((bytes) => bytes ?? Promise.reject(cacheMiss)), fetched]);
  } catch (error) {
    signal.throwIfAborted();
    const failure = networkFailure ?? error;
    reportResourceFailure(failure);
    throw failure;
  } finally {
    controller.abort();
  }
}

// Derived layout pages use this same storage budget and recency policy.
export { read as readPersistentResourceBytes, write as writePersistentResourceBytes };
