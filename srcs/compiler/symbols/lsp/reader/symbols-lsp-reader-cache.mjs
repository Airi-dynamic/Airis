/** File checkpoints for stateless LSP reader requests only. Hierarchy opaque
 * items and diagnostics must come from the current process, never old caches. */
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PositionQueryCache } from "../../providers/symbols-query-cache.mjs";
import { keyOf } from "../../../storage/content-identity.mjs";
import {
  requestLspReaderRecord,
  readerCapturedResult,
  preserveReaderCapture,
} from "./symbols-lsp-reader-response.mjs";

const reusable = new Set([
  "textDocument/documentSymbol",
  "textDocument/documentHighlight",
  "textDocument/inlayHint",
  "workspace/symbol",
]);
function convert(value, uri, key) {
  if (key === "data") return value; // opaque protocol data cannot be rematerialized
  if (Array.isArray(value)) return value.map((item) => convert(item, uri, key));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, convert(item, uri, name)]));
  return key === "uri" && typeof value === "string" ? uri(value) : value;
}
export class LspReaderQueryCache {
  constructor(
    root,
    identity,
    session,
    sources,
    beforeSave,
    registry,
    beforeRequest = () => {},
    { onInvalid } = {},
  ) {
    this.captured = typeof session.requestCaptured === "function";
    this.cache = new PositionQueryCache(
      root,
      keyOf(this.captured ? "lsp-reader-query-cache/4" : "lsp-reader-query-cache/3", identity),
      { onInvalid },
    );
    this.registry = registry;
    this.session = session;
    this.sources = sources;
    this.beforeSave = beforeSave;
    this.files = new Map();
    this.beforeRequest = beforeRequest;
    this.byName = new Map(
      [...sources].map(([absolute, source]) => [source.name, { absolute, hash: source.hash }]),
    );
    this.counters = { actual: 0, attempted: 0, reused: 0, freshHierarchy: 0, freshDiagnostics: 0 };
  }
  source(uri) {
    if (this.registry) return this.registry.lookup(uri);
    if (!uri?.startsWith("file:")) return null;
    try {
      return this.sources.get(path.resolve(fileURLToPath(uri))) ?? null;
    } catch {
      return null;
    }
  }
  async file(source) {
    const name = source?.name ?? "@workspace",
      hash = source?.hash ?? this.cache.identity;
    if (!this.files.has(name)) this.files.set(name, this.cache.file(name, hash, this.cache.identity));
    return this.files.get(name);
  }
  async request(method, params, { signal, timeout = 60000 } = {}) {
    if (signal?.aborted) throw signal.reason ?? Error("LSP reader cache cancelled");
    const fresh = async () => {
      // Admission is for real RPC work, never completed checkpoint lookups.
      const admission = this.beforeRequest(method, params);
      if (admission && typeof admission.then === "function") await admission;
      if (signal?.aborted) throw signal.reason ?? Error("LSP reader cache cancelled");
      this.counters.attempted++;
      const record = await requestLspReaderRecord(this.session, method, params, timeout);
      const response = record.response;
      try {
        if (signal?.aborted) throw signal.reason ?? Error("LSP reader cache cancelled");
        if (response === undefined) throw Error("LSP reader omitted response");
        if (reusable.has(method) && response !== null && !Array.isArray(response))
          throw Error(`invalid LSP reader cache response: ${method}`);
        await this.beforeSave();
        this.counters.actual++;
        if (
          method.includes("Hierarchy") ||
          method.startsWith("callHierarchy/") ||
          method.startsWith("typeHierarchy/")
        )
          this.counters.freshHierarchy++;
        if (method.includes("diagnostic")) this.counters.freshDiagnostics++;
        return record;
      } catch (error) {
        throw preserveReaderCapture(error, record.capture);
      }
    };
    if (!reusable.has(method)) return fresh();
    const source = this.source(params.textDocument?.uri);
    if (params.textDocument?.uri && !source) throw Error("LSP reader cache source is not frozen");
    const origins = new Map();
    const normalized = convert(params, (uri) => {
      const target = this.source(uri);
      if (!target) return uri;
      origins.set(uri, [target.name, target.hash]);
      return { frozenReaderFile: target.name };
    });
    const file = await this.file(source),
      key = keyOf(method, normalized);
    const old = await this.cache.get(
      file,
      key,
      this.captured
        ? {
            validate: (old) => {
              const original = readerCapturedResult(old.capture, method, old.params);
              if (keyOf(original) !== keyOf(old.response))
                throw Error("reader checkpoint differs from its original JSON-RPC response");
            },
          }
        : {},
    );
    if (
      old?.method === method &&
      Object.hasOwn(old, "response") &&
      (old.response === null || Array.isArray(old.response)) &&
      Array.isArray(old.origins)
    ) {
      const rebasing = new Map();
      let valid = true;
      for (const origin of old.origins) {
        if (
          !Array.isArray(origin) ||
          origin.length !== 3 ||
          origin.some((value) => typeof value !== "string")
        ) {
          valid = false;
          break;
        }
        const [uri, name, hash] = origin;
        const target = this.byName.get(name);
        if (!target || target.hash !== hash) {
          valid = false;
          break;
        }
        rebasing.set(uri, this.registry?.uri(name) ?? pathToFileURL(target.absolute).href);
      }
      if (valid) {
        await this.beforeSave();
        this.counters.reused++;
        return {
          response: convert(old.response, (uri) => rebasing.get(uri) ?? uri),
          originalResponse: old.response,
          ...(old.capture ? { capture: old.capture } : {}),
          reused: true,
          origins: old.origins,
        };
      }
    }
    const record = await fresh();
    convert(record.response, (uri) => {
      const target = this.source(uri);
      if (target) origins.set(uri, [target.name, target.hash]);
      return uri;
    });
    await this.cache.set(file, key, {
      method,
      params,
      response: record.response,
      ...(record.capture ? { capture: record.capture } : {}),
      origins: [...origins].map(([uri, [name, hash]]) => [uri, name, hash]),
    });
    return record;
  }
  async finishFile(name) {
    const file = this.files.get(name);
    if (file) {
      await this.beforeSave({ checkpoint: true });
      await this.cache.save(await file);
    }
  }
  // Unfinished records are never a successful file checkpoint. Failure and
  // cancellation keep only files explicitly validated through finishFile().
  async dispose({ completed = false } = {}) {
    try {
      if (completed) {
        await this.beforeSave({ full: true });
        for (const file of this.files.values()) await this.cache.save(await file);
      }
    } finally {
      this.files.clear();
    }
  }
}
