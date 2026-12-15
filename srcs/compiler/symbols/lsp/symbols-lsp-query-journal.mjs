/** Durable raw RPCs independent of position conversion and target expansion.
 * Only stateless Java source/position methods are enabled initially. Hierarchy
 * handles, workspace search and mutation are deliberately not replayed. */
import { PositionQueryCache } from "../providers/symbols-query-cache.mjs";
import { canonical, keyOf } from "../../storage/content-identity.mjs";
import { JDT_SOURCE_ATTACHMENT_COMMAND } from "../java/symbols-jdt-source-preflight.mjs";
const methods = new Set([
  "textDocument/hover",
  "textDocument/definition",
  "textDocument/declaration",
  "textDocument/typeDefinition",
  "textDocument/implementation",
  "textDocument/references",
  "java/classFileContents",
]);
export function replayableQueryCapture(capture, method, params) {
  return (
    capture?.kind === "lsp-response/1" &&
    capture.request?.jsonrpc === "2.0" &&
    capture.response?.jsonrpc === "2.0" &&
    capture.request.method === method &&
    (Number.isSafeInteger(capture.request.id) ||
      (typeof capture.request.id === "string" && capture.request.id.length > 0)) &&
    capture.request.id === capture.response.id &&
    Object.hasOwn(capture.response, "result") &&
    !Object.hasOwn(capture.response, "error") &&
    canonical(capture.request.params) === canonical(params)
  );
}
export class LspQueryJournal {
  // Record/byte boundaries spool CAS pages, not trusted manifests. Input seals
  // occur on age, expensive RPCs, eviction and explicit completion. A crash or
  // failed seal loses only the uncommitted tail; orphan CAS pages are not proof.
  constructor(
    root,
    identity,
    {
      verify,
      checkHealth,
      maxRecords = 128,
      maxBytes = 8 * 1024 * 1024,
      maxAgeMs = 30000,
      expensiveMs = 1000,
      maxFiles = 8,
      clock = () => performance.now(),
    } = {},
  ) {
    if (
      typeof checkHealth !== "function" ||
      typeof verify !== "function" ||
      typeof clock !== "function" ||
      [maxRecords, maxBytes, maxAgeMs, expensiveMs, maxFiles].some((n) => !Number.isFinite(n) || n <= 0)
    )
      throw Error("invalid raw query journal policy");
    Object.assign(this, {
      verify,
      checkHealth,
      maxRecords,
      maxBytes,
      maxAgeMs,
      expensiveMs,
      maxFiles,
      clock,
    });
    this.cache = new PositionQueryCache(root, keyOf("java-stateless-rpc-journal/1", identity));
    this.files = new Map();
    this.dirty = new Set();
    this.records = 0;
    this.bytes = 0;
    this.sealedAt = this.clock();
    this.unstagedRecords = 0;
    this.unstagedBytes = 0;
    this.stats = {
      actual: 0,
      reused: 0,
      commits: 0,
      discardedFiles: 0,
      methods: {},
      slowest: null,
      sealMs: 0,
      persistMs: 0,
      committedRecords: 0,
      committedBytes: 0,
      maxBatchBytes: 0,
      spools: 0,
      spoolMs: 0,
      spooledRecords: 0,
      spooledBytes: 0,
      maxSpoolBytes: 0,
    };
  }
  async query({ method, params, file, sourceHash, collect }) {
    this.healthy();
    if (
      !methods.has(method) &&
      !(method === "workspace/executeCommand" && params?.command === JDT_SOURCE_ATTACHMENT_COMMAND)
    )
      return collect();
    const metric = (this.stats.methods[method] ??= { actual: 0, reused: 0, elapsedMs: 0 });
    const key = keyOf(file, sourceHash);
    if (!this.files.has(key)) {
      if (this.files.size >= this.maxFiles) {
        // Sealed/read-only entries need no new inventory attestation to evict.
        // Flushing on every miss after the pool fills degenerates into a full SDK
        // scan per dependency file. Seal only when all retained entries are dirty.
        let victim = [...this.files].find(([, entry]) => !this.dirty.has(entry))?.[0];
        if (victim === undefined) {
          await this.flush();
          victim = this.files.keys().next().value;
        }
        this.files.delete(victim);
      }
      this.files.set(key, await this.cache.file(file, sourceHash, "stateless-rpc"));
    }
    const checkpoint = this.files.get(key),
      requestKey = keyOf(method, params);
    const previous = await this.cache.get(checkpoint, requestKey);
    if (replayableQueryCapture(previous?.capture, method, params)) {
      this.stats.reused++;
      metric.reused++;
      return previous.capture;
    }
    const started = this.clock();
    this.stats.actual++;
    metric.actual++;
    let capture, rpcElapsed;
    try {
      capture = await collect();
    } finally {
      const elapsedMs = (rpcElapsed = this.clock() - started);
      metric.elapsedMs += elapsedMs;
      if (!this.stats.slowest || elapsedMs > this.stats.slowest.elapsedMs)
        this.stats.slowest = { method, file, params, elapsedMs };
    }
    // Errors and malformed envelopes remain in the caller's diagnostic path;
    // they cannot become a permanently cached transient failure.
    if (!replayableQueryCapture(capture, method, params)) return capture;
    this.healthy();
    await this.cache.set(checkpoint, requestKey, { capture });
    this.dirty.add(checkpoint);
    const bytes = Buffer.byteLength(canonical(capture));
    this.records++;
    this.bytes += bytes;
    this.unstagedRecords++;
    this.unstagedBytes += bytes;
    try {
      if (this.clock() - this.sealedAt >= this.maxAgeMs || rpcElapsed >= this.expensiveMs) await this.flush();
      else if (this.unstagedRecords >= this.maxRecords || this.unstagedBytes >= this.maxBytes)
        await this.stage();
    } catch (error) {
      this.failure = error;
      error.lspFailure ??= {
        method,
        params,
        file,
        phase: "raw-journal-seal",
        capture,
        validForReuse: false,
        message: error.message,
      };
      throw error;
    }
    return capture;
  }
  async stage() {
    this.healthy();
    if (!this.unstagedRecords) return;
    const started = this.clock();
    try {
      for (const file of this.dirty) await this.cache.stage(file);
      this.healthy();
    } catch (error) {
      this.failure = error;
      throw error;
    } finally {
      this.stats.spoolMs += this.clock() - started;
    }
    this.stats.spools++;
    this.stats.spooledRecords += this.unstagedRecords;
    this.stats.spooledBytes += this.unstagedBytes;
    this.stats.maxSpoolBytes = Math.max(this.stats.maxSpoolBytes, this.unstagedBytes);
    this.unstagedRecords = 0;
    this.unstagedBytes = 0;
  }
  async flush() {
    this.healthy();
    if (!this.dirty.size) return;
    await this.stage();
    const sealStarted = this.clock();
    try {
      await this.verify({ checkpoint: true });
      this.healthy();
    } catch (error) {
      this.failure = error;
      throw error;
    } finally {
      this.stats.sealMs += this.clock() - sealStarted;
    }
    const persistStarted = this.clock();
    for (const file of this.dirty) await this.cache.save(file);
    this.stats.persistMs += this.clock() - persistStarted;
    this.stats.committedRecords += this.records;
    this.stats.committedBytes += this.bytes;
    this.stats.maxBatchBytes = Math.max(this.stats.maxBatchBytes, this.bytes);
    this.stats.commits++;
    this.dirty.clear();
    this.records = 0;
    this.bytes = 0;
    this.sealedAt = this.clock();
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
    this.stats.discardedFiles += this.dirty.size;
    this.dirty.clear();
    this.files.clear();
  }
}
