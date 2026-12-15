import path from "node:path";
import {
  readSemanticCheckpoint as readFile,
  writeSemanticCheckpoint as atomicWrite,
} from "../../semantic/article/semantic-checkpoint-transaction.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { ContentStore } from "../../storage/storage-access.mjs";
import {
  putRawQueryObject,
  readRawQueryObject,
  rawQueryReferenceKey,
} from "../../storage/query/raw-query-codec.mjs";

const queryHash = (key) => typeof key === "string" && /^[a-f0-9]{64}$/u.test(key);
const positionFileKey = (identity, name, sourceHash, context) =>
  keyOf("file-position-query-cache/1", identity, name, sourceHash, context);

/** Serial collector transaction: only sealed batches become durable manifests.
 * CAS blobs without a manifest are not reusable checkpoints. A failed capture
 * discards its uncommitted tail; it never flushes from finally. */
export class PositionCheckpointBatch {
  constructor(cache, { verify, checkHealth, maxFiles = 16, maxRecords = 512, maxBytes = 8 * 1024 * 1024 }) {
    if (
      typeof checkHealth !== "function" ||
      (verify !== undefined && verify !== null && typeof verify !== "function") ||
      [maxFiles, maxRecords, maxBytes].some((n) => !Number.isSafeInteger(n) || n < 1)
    )
      throw Error("invalid position checkpoint batch");
    Object.assign(this, { cache, verify, checkHealth, maxFiles, maxRecords, maxBytes });
    this.pending = new Map();
    this.stats = { stagedFiles: 0, cleanFiles: 0, seals: 0, committedFiles: 0, discardedFiles: 0 };
  }
  async file(name, hash, context) {
    const pending = this.pending.get(positionFileKey(this.cache.identity, name, hash, context));
    return pending?.file ?? this.cache.file(name, hash, context);
  }
  async stage(file) {
    this.healthy();
    if (!file.dirty) {
      this.stats.cleanFiles++;
      return false;
    }
    let records = 0,
      bytes = 0;
    for (const index of file.dirtyPages)
      for (const [, raw] of file.pages[index].entries) {
        records++;
        bytes += Buffer.byteLength(JSON.stringify(raw));
      }
    this.pending.set(file.key, { file, records, bytes });
    this.stats.stagedFiles++;
    const totals = [...this.pending.values()].reduce((n, f) => [n[0] + f.records, n[1] + f.bytes], [0, 0]);
    if (this.pending.size >= this.maxFiles || totals[0] >= this.maxRecords || totals[1] >= this.maxBytes)
      return this.flush();
    return false;
  }
  async flush() {
    this.healthy();
    if (!this.pending.size) return false;
    try {
      await this.verify?.({ checkpoint: true });
      this.stats.seals++;
    } catch (error) {
      this.failure = error;
      throw error;
    }
    this.healthy();
    for (const [key, { file }] of this.pending) {
      await this.cache.save(file);
      this.stats.committedFiles++;
      this.pending.delete(key);
    }
    return true;
  }
  /** Explicit page boundaries must be durable even when a slow file cannot
   * reach batch size within the remaining runtime budget. Small-file stage()
   * still batches seals. Never publish a progress checkpoint before this ends. */
  async checkpoint(file) {
    await this.stage(file);
    await this.flush();
  }
  healthy() {
    if (this.failure) throw this.failure;
    try {
      this.checkHealth();
    } catch (error) {
      this.failure = error;
      throw error;
    }
  }
  discard() {
    this.stats.discardedFiles += this.pending.size;
    this.pending.clear();
  }
}

/** File-local raw responses only: no delivered files or recursive queue can be restored from here. */
export class PositionQueryCache {
  constructor(root, identity, { onInvalid } = {}) {
    this.root = root;
    this.identity = identity;
    this.store = new ContentStore(root);
    this.referenceObjects = new WeakMap();
    this.referenceBlobs = new Map();
    this.onInvalid = onInvalid;
  }
  async object(ref) {
    return readRawQueryObject(this.store, ref);
  }
  async file(name, sourceHash, context) {
    const key = positionFileKey(this.identity, name, sourceHash, context);
    const filename = path.join(this.root, "lsp-query-checkpoints", key + ".json");
    let responses = {},
      pages = [],
      offsetPages = new Map();
    let manifestRead = false,
      cacheStatus = { state: "miss" };
    const invalid = (reason, message) => {
      throw Object.assign(Error(message), { cacheReason: reason });
    };
    try {
      const encoded = await readFile(filename, "utf8");
      manifestRead = true;
      const record = JSON.parse(encoded);
      if (!record || record.key !== key) invalid("identity-mismatch", "raw cache manifest identity differs");
      if (![1, 2].includes(record.version))
        invalid("version-mismatch", "raw cache manifest version is unsupported");
      {
        if (
          !Array.isArray(record.pages) ||
          (record.version === 1 && record.pages.some((ref) => typeof ref !== "string"))
        )
          invalid("invalid-page-list", "invalid raw cache manifest");
        const objects = await Promise.all(
          record.pages.map(async (hash) => {
            try {
              return await this.object(hash);
            } catch (error) {
              throw Object.assign(error, { cacheReason: "unreadable-object" });
            }
          }),
        );
        for (const [index, object] of objects.entries()) {
          if (!object || Array.isArray(object) || typeof object !== "object")
            invalid("invalid-page", "invalid raw cache page");
          const entries = new Map(Object.entries(object));
          if (entries.size > 64) invalid("oversized-page", "oversized raw cache page");
          for (const [offset, raw] of entries) {
            if (
              !(
                queryHash(offset) ||
                (/^(?:0|[1-9]\d*)$/u.test(offset) && Number.isSafeInteger(Number(offset)))
              ) ||
              offsetPages.has(offset)
            )
              invalid("invalid-offset", "invalid or duplicate raw cache offset");
            responses[offset] = raw;
            offsetPages.set(offset, index);
          }
          pages.push({ entries, hash: record.pages[index] });
        }
      }
      cacheStatus = { state: "hit" };
    } catch (error) {
      /* Unverifiable raw caches are never evidence; repeat the real query. */
      responses = {};
      pages = [];
      offsetPages = new Map();
      // A missing manifest is an ordinary cold miss; a missing referenced
      // object is corruption. Never hide either behind a synthetic empty answer.
      if (manifestRead || error.code !== "ENOENT") {
        const reason =
          error.cacheReason ??
          (error instanceof SyntaxError
            ? "invalid-json"
            : error.code === "ENOENT"
              ? "missing-object"
              : "unreadable-checkpoint");
        cacheStatus = { state: "invalid", reason };
        this.onInvalid?.({
          code: "RAW_CHECKPOINT_INVALID",
          level: "file",
          identity: this.identity,
          file: key,
          source: name,
          reason,
          message: error.message,
        });
      }
    }
    return { key, filename, responses, pages, offsetPages, dirtyPages: new Set(), dirty: false, cacheStatus };
  }
  async get(file, offset, { validate, onInvalid } = {}) {
    const raw = file.responses[offset];
    if (!raw || raw.queryFailure) return null;
    const references = raw.relations?.references;
    const referenceBlob =
      references?.rawReferenceBlob ??
      (references?.kind === "lsp-response/1" ? references.response?.result?.rawReferenceBlob : null);
    const blobKey = referenceBlob && rawQueryReferenceKey(referenceBlob);
    try {
      if (validate) await validate(raw);
      if (!referenceBlob) return raw;
      if (!this.referenceBlobs.has(blobKey)) this.referenceBlobs.set(blobKey, this.object(referenceBlob));
      const restored = await this.referenceBlobs.get(blobKey);
      return {
        ...raw,
        relations: {
          ...raw.relations,
          references: references.rawReferenceBlob
            ? restored
            : { ...references, response: { ...references.response, result: restored } },
        },
      };
    } catch (error) {
      this.referenceBlobs.delete(blobKey);
      delete file.responses[offset];
      const index = file.offsetPages.get(String(offset));
      if (index !== undefined) {
        file.pages[index].entries.delete(String(offset));
        file.offsetPages.delete(String(offset));
        file.dirtyPages.add(index);
      }
      file.dirty = true;
      (onInvalid ?? this.onInvalid)?.({
        code: "RAW_CHECKPOINT_INVALID",
        level: "position",
        identity: this.identity,
        file: file.key,
        offset,
        message: error.message,
      });
      return null;
    }
  }
  async set(file, offset, raw) {
    // Shared reader caches use keyOf(method, frozen params), not byte offsets.
    if (!queryHash(offset) && (!Number.isSafeInteger(offset) || offset < 0))
      throw Error("invalid raw cache offset or query hash");
    let stored = raw;
    const references = raw.relations?.references;
    const referenceValues = Array.isArray(references)
      ? references
      : references?.kind === "lsp-response/1" && Array.isArray(references.response?.result)
        ? references.response.result
        : null;
    if (referenceValues?.length) {
      if (!this.referenceObjects.has(referenceValues))
        this.referenceObjects.set(
          referenceValues,
          putRawQueryObject(this.store, referenceValues).catch((error) => {
            this.referenceObjects.delete(referenceValues);
            throw error;
          }),
        );
      stored = {
        ...raw,
        relations: {
          ...raw.relations,
          references: Array.isArray(references)
            ? { rawReferenceBlob: await this.referenceObjects.get(referenceValues) }
            : {
                ...references,
                response: {
                  ...references.response,
                  result: { rawReferenceBlob: await this.referenceObjects.get(referenceValues) },
                },
              },
        },
      };
    }
    file.responses[offset] = stored;
    const key = String(offset);
    let index = file.offsetPages.get(key);
    if (index === undefined) {
      index = file.pages.length - 1;
      if (index < 0 || file.pages[index].entries.size >= 64) {
        index = file.pages.length;
        file.pages.push({ entries: new Map(), hash: null });
      }
      file.offsetPages.set(key, index);
    }
    file.pages[index].entries.set(key, stored);
    file.dirtyPages.add(index);
    file.dirty = true;
  }
  /** Spool immutable pages without publishing a reusable checkpoint. A new
   * reader still sees only the previous manifest (or a miss). dirty remains
   * true until the owner verifies inputs and calls save(). */
  async stage(file) {
    if (!file.dirty) return;
    // Page membership is stable across checkpoints. Only changed/new pages are
    // encoded again, even when target expansion adds offsets out of order.
    // v2 can reference compressed objects; unchanged legacy v1 page hashes
    // remain untouched. Compression never enters the language-query key.
    for (const index of file.dirtyPages) {
      const page = file.pages[index];
      page.hash = await putRawQueryObject(this.store, Object.fromEntries(page.entries));
    }
    file.dirtyPages.clear();
  }
  async save(file) {
    if (!file.dirty) return;
    await this.stage(file);
    await atomicWrite(
      file.filename,
      JSON.stringify({ version: 2, key: file.key, pages: file.pages.map((page) => page.hash) }),
    );
    file.dirty = false;
  }
}
