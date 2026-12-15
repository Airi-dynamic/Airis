import { randomUUID, createHash } from "node:crypto";
import { digest, canonical, keyOf } from "../storage/content-identity.mjs";
import { mkdir, readFile, writeFile, rename, rm, link, copyFile, chmod, open, lstat } from "node:fs/promises";
import path from "node:path";
import { constants, createReadStream, readFileSync } from "node:fs";
import { nodeRecordPath, readNodeRecord, validNodeRecord } from "../storage/node-records.mjs";
import {
  preparedRegionMemoStore,
  nativeMinimapLeafMemoStore,
  semanticQueryMemoStore,
} from "../article/regions/prepared-region-memo-store.mjs";
import { withRendererProducedBytes } from "../renderer/renderer-produced-bytes.mjs";
import {
  recordSemanticObject,
  admitSemanticWrite,
  recordSemanticPublication,
} from "../storage/storage-observation.mjs";
import {
  readStoredPreparedMetadata,
  writeStoredPreparedMetadata,
} from "../article/units/prepared-unit-metadata-store.mjs";
import { installStorageProvider } from "../storage/storage-access.mjs";
import { ioConcurrency } from "../execution/execution-access.mjs";
import "../../scripts/config/hardware.mjs";
import { progressEnabled, withTask } from "../../platform/task-progress.mjs";

import { fileStamp, stableTimestamp } from "../storage/dependencies/file-stamp.mjs";
import { digestFileChunks, fileDigest } from "../storage/dependencies/file-digest.mjs";
// Process-local proofs only. Retired output namespaces cannot grow this table
// without bound, and a serialized flag never certifies a filesystem object.
const verifiedFiles = new Map(),
  MAX_FILE_PROOFS = 32768;
let verifiedFileCursor,
  proofUpdates = 0;
function rememberVerifiedFile(file, stamp) {
  verifiedFiles.delete(file);
  // Reusing a cursor avoids rescanning a long deleted prefix for every new
  // file. Reset after bounded mutations, including refreshes with no eviction,
  // so an idle cursor cannot retain old Map tables through unbounded churn.
  if (++proofUpdates >= MAX_FILE_PROOFS) {
    verifiedFileCursor = undefined;
    proofUpdates = 0;
  }
  if (verifiedFiles.size >= MAX_FILE_PROOFS) {
    let oldest = (verifiedFileCursor ??= verifiedFiles.keys()).next();
    if (oldest.done) {
      verifiedFileCursor = verifiedFiles.keys();
      oldest = verifiedFileCursor.next();
    }
    if (!oldest.done) verifiedFiles.delete(oldest.value);
  }
  verifiedFiles.set(file, stamp);
}
export { digest, canonical, keyOf };
export async function atomicWrite(file, bytes, { signal, beforePublish } = {}) {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await admitSemanticWrite(file, Buffer.byteLength(bytes));
    signal?.throwIfAborted();
    try {
      await writeFile(temporary, bytes);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(temporary, bytes);
    }
    signal?.throwIfAborted();
    beforePublish?.();
    await rename(temporary, file);
    recordSemanticPublication(file, bytes);
    // A successful rename consumed our temporary entry. Neither mkdir on an
    // existing parent nor unlink of that now-absent entry is necessary per blob.
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
export class ContentStore {
  get writeConcurrency() {
    return ioConcurrency();
  }
  constructor(root) {
    this.root = root;
    this.sharingMetrics = { linked: 0, written: 0, hintsMissed: 0 };
    this.readMetrics = { reads: 0, bytes: 0, digests: 0, metadataHits: 0 };
  }
  readPreparedMetadata(reference, fields, options) {
    return readStoredPreparedMetadata(this.root, reference, fields, options);
  }
  writePreparedMetadata(reference, objects, options) {
    return writeStoredPreparedMetadata(this.root, reference, objects, options);
  }
  file(hash) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw Error("invalid content address");
    return path.join(this.root, "blobs", hash.slice(0, 2), hash);
  }
  /** Metadata can reuse only a digest established on the same stable open
   * file. Content consumers still receive their own bytes; existence checks
   * need neither a second full read nor a second hash of unchanged content. */
  async #readVerified(hash, content, expectedBytes) {
    const file = this.file(hash);
    let descriptor;
    try {
      // A prior digest authenticates only this exact stable filesystem
      // witness. Recheck its current regular pathname without opening another
      // descriptor; first observations and changed witnesses still read below.
      const verified = !content && verifiedFiles.get(file);
      if (verified) {
        const current = await lstat(file, { bigint: true });
        if (!current.isFile())
          throw Object.assign(Error("CAS object is not a regular file: " + file), {
            code: current.isDirectory() ? "EISDIR" : "EINVAL",
          });
        if (expectedBytes !== undefined && current.size !== BigInt(expectedBytes)) return null;
        if (stableTimestamp(current) && fileStamp(current) === verified) {
          this.readMetrics.metadataHits++;
          recordSemanticObject(this.root, hash);
          return true;
        }
        verifiedFiles.delete(file);
      }
      descriptor = await open(file, "r");
      const before = await descriptor.stat({ bigint: true }),
        stamp = fileStamp(before);
      if (!before.isFile())
        throw Object.assign(Error("CAS object is not a regular file: " + file), {
          code: before.isDirectory() ? "EISDIR" : "EINVAL",
        });
      if (expectedBytes !== undefined && before.size !== BigInt(expectedBytes)) return null;
      const known = stableTimestamp(before) && verifiedFiles.get(file) === stamp;
      if (!stableTimestamp(before)) verifiedFiles.delete(file);
      if (!content && known) {
        this.readMetrics.metadataHits++;
        recordSemanticObject(this.root, hash);
        return true;
      }
      let bytes, checkedHash, readBytes;
      if (content || before.size <= 65536n) {
        bytes = await descriptor.readFile();
        readBytes = bytes.length;
      } else {
        // A first availability check authenticates the whole object without
        // retaining it. Keep the same open inode and the existing identity
        // checks; this stream never grants content or pathname ownership.
        ({ hash: checkedHash, bytes: readBytes } = await digestFileChunks(
          descriptor.createReadStream({ autoClose: false, highWaterMark: 65536 }),
        ));
      }
      const after = await descriptor.stat({ bigint: true });
      this.readMetrics.reads++;
      this.readMetrics.bytes += readBytes;
      if (fileStamp(after) !== stamp || BigInt(readBytes) !== before.size) {
        verifiedFiles.delete(file);
        // Replacing this path can unlink our still-open inode and change its
        // ctime without changing these bytes. Authenticate the captured data;
        // never transfer that proof to the replacement pathname.
        if (content) {
          this.readMetrics.digests++;
          if (digest(bytes) === hash) {
            recordSemanticObject(this.root, hash);
            return bytes;
          }
        }
        return null;
      }
      if (!known) {
        this.readMetrics.digests++;
        if ((checkedHash ?? digest(bytes)) !== hash) {
          verifiedFiles.delete(file);
          return null;
        }
        // A proof born inside the timestamp race window cannot become safe
        // merely by waiting: another write may have shared that same stamp.
        if (stableTimestamp(after)) rememberVerifiedFile(file, stamp);
      } else this.readMetrics.metadataHits++;
      recordSemanticObject(this.root, hash);
      return content ? bytes : true;
    } catch (error) {
      if (error.code === "ENOENT") {
        verifiedFiles.delete(file);
        return null;
      }
      throw error;
    } finally {
      await descriptor?.close();
    }
  }
  async get(hash) {
    return withRendererProducedBytes(async (produced) => {
      const snapshot = produced?.read(this.root, hash);
      if (snapshot !== undefined) {
        recordSemanticObject(this.root, hash);
        return snapshot;
      }
      const bytes = await this.#readVerified(hash, true);
      if (bytes) return bytes;
      return null;
    });
  }
  /** Capture and authenticate content once when the caller needs every byte.
   * A matching digest proves this owned Buffer even if the pathname changes
   * during the read. It establishes no metadata proof for that mutable path. */
  async getAuthenticated(hash, { dedicatedReader = false } = {}) {
    const file = this.file(hash);
    let bytes;
    try {
      // A worker devoted to a deep traversal can own its local reads. Keep
      // the same digest proof and never publish an inode witness from them.
      bytes = dedicatedReader ? readFileSync(file) : await readFile(file);
    } catch (error) {
      if (error.code === "ENOENT") {
        verifiedFiles.delete(file);
        return null;
      }
      throw error;
    }
    this.readMetrics.reads++;
    this.readMetrics.bytes += bytes.length;
    this.readMetrics.digests++;
    if (digest(bytes) !== hash) {
      verifiedFiles.delete(file);
      return null;
    }
    recordSemanticObject(this.root, hash);
    return bytes;
  }
  async has(hash, expectedBytes) {
    if (expectedBytes !== undefined && (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0))
      throw Error("invalid expected content length");
    return Boolean(await this.#readVerified(hash, false, expectedBytes));
  }
  /** Publish an independent inode; explicit audits authenticate the copied bytes.
   * FICLONE may share storage extents, never writable inode identity. The
   * filesystem falls back to an ordinary copy when reflinks are unavailable.
   * The caller has already created and checked the destination parents. */
  async copyTo(hash, file, mode = 0o666 & ~process.umask(), { verify = true } = {}) {
    const source = this.file(hash);
    const temporary = file + "." + process.pid + "." + randomUUID() + ".tmp";
    let published = false;
    try {
      await copyFile(source, temporary, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      if (verify && (await fileDigest(temporary)) !== hash) return false;
      await chmod(temporary, mode);
      await rename(temporary, file);
      recordSemanticObject(this.root, hash);
      published = true;
      return true;
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    } finally {
      if (!published) await rm(temporary, { force: true });
    }
  }
  async put(bytes) {
    return withRendererProducedBytes(async (produced) => {
      const captured = Buffer.from(bytes);
      // Buffer.from(ArrayBuffer) shares memory; every other supported byte view
      // above is already copied. Own the snapshot before the first async read.
      const buffer = captured.buffer === bytes ? Buffer.from(captured) : captured;
      const hash = digest(buffer);
      if (!(await this.has(hash))) {
        // Every output scope addresses this shared CAS directly. Publishing a
        // new blob needs no second ownership index: receipts and semantic leases
        // already retain its authenticated content address.
        await atomicWrite(this.file(hash), buffer);
        this.sharingMetrics.written += buffer.length;
      }
      recordSemanticObject(this.root, hash, true);
      produced?.remember(this.root, hash, buffer);
      return hash;
    });
  }
  /** Publish owned byte chunks without retaining the complete object. A
   * producer keeps each yielded view stable until the next iterator request;
   * the write owns its current bounded copy before crossing an async boundary.
   * Only a complete, hashed temporary file can acquire a CAS address. Adoption
   * additionally binds those bytes to the caller's existing authenticated ID. */
  async putChunks(chunks, { signal, expectedHash } = {}) {
    signal?.throwIfAborted();
    await mkdir(this.root, { recursive: true });
    const temporary = path.join(this.root, `stream-${process.pid}-${randomUUID()}.tmp`),
      hash = createHash("sha256");
    let descriptor,
      bytes = 0;
    try {
      await admitSemanticWrite(temporary, 0);
      descriptor = await open(temporary, "wx");
      for await (const chunk of chunks) {
        if (!(chunk instanceof Uint8Array)) throw TypeError("CAS chunks must be byte views");
        for (let from = 0; from < chunk.length; from += 65536) {
          signal?.throwIfAborted();
          const owned = Buffer.from(chunk.subarray(from, from + 65536));
          await admitSemanticWrite(temporary, owned.length);
          await descriptor.writeFile(owned, { signal });
          hash.update(owned);
          bytes += owned.length;
        }
      }
      await descriptor.close();
      descriptor = null;
      signal?.throwIfAborted();
      const identity = hash.digest("hex");
      if (expectedHash !== undefined && identity !== expectedHash)
        throw Error("Streamed object differs from its authenticated content address");
      const present = await this.has(identity, bytes);
      signal?.throwIfAborted();
      if (!present) {
        const target = this.file(identity);
        await mkdir(path.dirname(target), { recursive: true });
        signal?.throwIfAborted();
        await rename(temporary, target);
        this.sharingMetrics.written += bytes;
      }
      recordSemanticObject(this.root, identity, true);
      return identity;
    } finally {
      try {
        await descriptor?.close();
      } finally {
        await rm(temporary, { force: true });
      }
    }
  }
  /**
   * 把一个**已校验过**的哈希（内容寻址，故文件名即内容）接进本存储，不重新读内容。
   *
   * 同一份字节在多个存储里各留一份时，逐条 readFile+sha256+write 的开销几乎全在
   * 每文件的系统调用上，而不在字节量上：实测 205,750 个导航对象（1.68 GiB，
   * 平均 8.6 KiB）"读-校验-写"要 39.5 s，copyFile 5.0 s，硬链接 3.9 s。
   *
   * 但这条路径**不是**冷启动 setup 的主项：setup 实测 42.6 s，其中
   * prepareSymbolOutputs 41.7 s，而它的大头是导航闭包的串行遍历（单个 75,940
   * 对象的闭包就要 22.7 s）——接线本身只占 ~3 s。改这里是为了不再把 1.68 GiB
   * 重写一遍，收益以「不重复写」为主，不以「省下来的秒数」为主。
   *
   * 优先硬链接：目标文件与源文件字节完全相同（同一个 inode），校验和依旧
   * 按定义成立，而目标树自己也从不原地改写 blob —— 换内容走的是 temp+rename，
   * 替换的是目录项而不是 inode，所以共享 inode 不会串改。跨文件系统时 link 报
   * EXDEV，回落到按原摘要入库的流式拷贝；两条路径产出的字节一致。
   *
   * 源必须是内容寻址的 blob（`<root>/blobs/aa/<hash>`）。调用方负责证明源内容
   * 与 hash 相符 —— 本方法只做「接线」，不代替校验。
   */
  async adopt(hash, sourceFile) {
    const target = this.file(hash);
    try {
      await admitSemanticWrite(target, 0);
      await link(sourceFile, target);
      recordSemanticObject(this.root, hash, true);
      return;
    } catch (error) {
      if (error.code === "EEXIST") {
        // 同名文件已在，但名字不等于内容：上一轮可能在这里留过一个损坏件。
        // Adoption needs the physical target, not a producer's owned snapshot.
        if (await this.#readVerified(hash, false)) return;
      } else if (error.code !== "ENOENT" && error.code !== "EXDEV") throw error;
    }
    // 源缺失时读会抛 ENOENT，由调用方转成「缺失/损坏」的明确错误；EXDEV 则本就要拷。
    await this.putChunks(createReadStream(sourceFile, { highWaterMark: 65536 }), { expectedHash: hash });
  }
}

/** Explicit dependencies enter keys; equal output hashes cut propagation off. */
export class CompilerSession {
  constructor(root, { force = false, privateMemo } = {}) {
    this.privateMemoKind = privateMemo;
    this.privateMemo =
      privateMemo === "prepared-semantic-region"
        ? preparedRegionMemoStore(root)
        : privateMemo === "minimap-native-leaves"
          ? nativeMinimapLeafMemoStore(root)
          : privateMemo === "semantic-query"
            ? semanticQueryMemoStore(root)
            : null;
    this.store = new ContentStore(root);
    this.root = root;
    this.force = force;
    this.inflight = new Map();
    this.generation = 0;
    this.counters = { hits: 0, misses: 0, shared: 0 };
  }
  invalidate() {
    this.generation++;
  }
  assertCurrent(generation) {
    if (generation !== this.generation) throw Error("obsolete compiler generation");
  }
  async node(type, version, parameters, dependencies, compute, options = {}) {
    const label =
      type === "page-physical-template"
        ? "准备完整物理阅读交付"
        : type === "content-reading-groups"
          ? "准备原生阅读组件组"
          : type === "native-reading-semantics"
            ? "准备完整原生阅读语义"
            : null;
    const run = () => this.#node(type, version, parameters, dependencies, compute, options);
    // Observe whole products, including cache restoration, without changing
    // their keys or emitting an event for each native row or delivery leaf.
    return label && progressEnabled()
      ? withTask(label, run, { kind: "phase", object: parameters?.page })
      : run();
  }
  async #node(type, version, parameters, dependencies, compute, options = {}) {
    const {
      verify = null,
      restore = null,
      validate = null,
      signal,
      onCache,
      waitForShared,
      captureResult,
    } = options;
    if (onCache !== undefined && typeof onCache !== "function")
      throw TypeError("node onCache must be a function");
    if (waitForShared !== undefined && typeof waitForShared !== "function")
      throw TypeError("node waitForShared must be a function");
    if (captureResult !== undefined && typeof captureResult !== "function")
      throw TypeError("node captureResult must be a function");
    // Representation validity applies to cold and warm results. Restoring a
    // cached node may also hydrate host state or reject missing referenced CAS
    // objects; that operation must not be replayed after a fresh computation.
    // Keep the old cache-only spelling at the API boundary for external callers.
    if (restore && validate) throw Error("node cannot specify both restore and legacy validate");
    const restoreCached = restore ?? validate;
    signal?.throwIfAborted();
    const key = keyOf("compiler-node/v1", type, version, parameters, dependencies);
    const generation = this.generation;
    const cacheDecision = (status, reason) => onCache?.(Object.freeze({ key, status, reason }));
    const assertCurrent = () => {
      this.assertCurrent(generation);
      signal?.throwIfAborted();
    };
    if (this.inflight.has(key)) {
      this.counters.shared++;
      const pending = this.inflight.get(key);
      const result = await (waitForShared ? waitForShared(pending) : pending);
      assertCurrent();
      if (verify && !(await verify(result.value))) throw Error(`invalid ${type} node representation`);
      assertCurrent();
      if (!restoreCached || (await restoreCached(result.value))) {
        assertCurrent();
        cacheDecision("reused", "inflight");
        return result;
      }
      // The shared computation has drained. A consumer whose host resources
      // cannot be restored may recompute instead of returning half-hydrated state.
      assertCurrent();
    }
    const run = async () => {
      const recordFile = nodeRecordPath(this.root, key);
      const privateType =
        this.privateMemoKind === "prepared-semantic-region"
          ? type === "prepared-semantic-region"
          : this.privateMemoKind === "semantic-query"
            ? type === "semantic-query"
            : this.privateMemoKind === "minimap-native-leaves" &&
              (type === "minimap-native-font-dependencies" || type === "minimap-native-layout");
      const memo = privateType ? this.privateMemo : null;
      let memoAvailable = Boolean(memo);
      let missReason = this.force ? "forced" : "record-unavailable";
      if (!this.force) {
        let cached;
        try {
          let packed = memo && (await memo.read(key, { beforePublish: assertCurrent }));
          if (packed?.unavailable) {
            memoAvailable = false;
            packed = undefined;
          }
          // A usable private namespace owns its misses too. Avoid probing a
          // loose record for every cold query; that backend remains available
          // when the private store is busy/corrupt or has no task scope.
          const privateMiss =
            memoAvailable &&
            ["minimap-native-leaves", "semantic-query"].includes(this.privateMemoKind) &&
            !packed;
          const record = packed ? packed.record : privateMiss ? null : await readNodeRecord(this.root, key);
          missReason = privateMiss ? "private-record-unavailable" : "invalid-record";
          if (validNodeRecord(record, key)) {
            missReason = "object-unavailable";
            const bytes = packed ? packed.bytes : await this.store.get(record.result);
            if (bytes) {
              assertCurrent();
              cached = { key, digest: record.result, value: JSON.parse(bytes) };
            }
          }
        } catch (error) {
          if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
          missReason = error instanceof SyntaxError ? "invalid-encoding" : "record-unavailable";
        }
        // A corrupt/missing object is a cache miss. A failing validator or
        // hydration callback is an actual operation failure, not a cache miss.
        if (cached) {
          if (verify && !(await verify(cached.value))) missReason = "invalid-representation";
          else if (restoreCached && !(await restoreCached(cached.value))) missReason = "restore-unavailable";
          else {
            assertCurrent();
            this.counters.hits++;
            cacheDecision("reused", "validated");
            return cached;
          }
        }
      }
      assertCurrent();
      this.counters.misses++;
      cacheDecision("miss", missReason);
      const value = await compute();
      assertCurrent();
      let encoded, normalized;
      if (captureResult) {
        // The query's live issuer opens only its own checked, normalized and
        // certified result, bound to this exact verifier. No wire flag opts in.
        ({ bytes: encoded, value: normalized } = captureResult(value, verify));
      } else {
        encoded = canonical(value);
        // Validate the same serialized representation that a future cache reader
        // receives. Invalid new outputs never acquire a successful memo receipt.
        normalized = JSON.parse(encoded);
        if (verify && !(await verify(normalized))) throw Error(`invalid ${type} node representation`);
      }
      assertCurrent();
      if (memoAvailable) {
        const published = await memo.publish(key, encoded, { beforePublish: assertCurrent });
        if (!published.unavailable) {
          try {
            assertCurrent();
          } catch (error) {
            await memo.retract(published);
            throw error;
          }
          return { key, digest: published.result, value: normalized };
        }
      }
      const result = await this.store.put(encoded);
      assertCurrent();
      const receipt = JSON.stringify({ version: 1, key, result });
      await atomicWrite(recordFile, receipt, { signal, beforePublish: assertCurrent });
      try {
        assertCurrent();
      } catch (error) {
        // An abort can race rename completion. Retract only this exact memo
        // receipt, never a blob or a different writer's result. Blobs remain
        // useful CAS data; no cancelled query is advertised as successful.
        if (
          (await readFile(recordFile, "utf8").catch((error) => {
            if (error.code === "ENOENT") return null;
            throw error;
          })) === receipt
        )
          await rm(recordFile, { force: true });
        throw error;
      }
      // Cold and warm paths must expose the same normalized property order.
      // HAST property order reaches serialized HTML and therefore page hashes.
      return { key, digest: result, value: normalized };
    };
    const promise = run().finally(() => this.inflight.delete(key));
    this.inflight.set(key, promise);
    return promise;
  }
}

installStorageProvider(
  Object.freeze({
    ContentStore,
    CompilerSession,
    atomicWrite,
    openUnitPlanStore: async (root, locator, options) => {
      if (locator?.version !== 1 || locator.kind !== "unit-plan-catalogue")
        throw Object.assign(Error("invalid unit plan locator"), { code: "UNIT_PLAN_INVALID" });
      const { openCataloguePlanObjects } = await import("../article/catalog/unit-catalogue.mjs");
      return openCataloguePlanObjects(root, locator.identity, options);
    },
  }),
);
