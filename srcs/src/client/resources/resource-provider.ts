import { ResourceFailure, reportResourceFailure } from "./resource-failure";
import { cachedBytes, validDigestAsync, type ResourcePhaseObserver } from "../search/index/cache";
import { PUBLIC_CONFIG } from "../../shared/public-config";

export type ScriptEncoding = "payload-script" | "search-script";
declare const __AIRI_DOC_INDEX_FILE__: string;

/** Only the configured mutable catalog and addressed search objects can load as scripts. */
export function isSearchFileResource(url: string, digest: string): boolean {
  try {
    const target = new URL(url);
    if (target.protocol !== "file:" || target.search || target.hash) return false;
    if (!digest) {
      if (typeof __AIRI_DOC_INDEX_FILE__ === "undefined") return false;
      const name = decodeURIComponent(target.pathname.split("/").at(-1)!);
      const configured = __AIRI_DOC_INDEX_FILE__.split("/").at(-1)!;
      if (name === configured) return true;
      const dot = configured.lastIndexOf(".");
      const stem = dot > 0 ? configured.slice(0, dot) : configured;
      const ext = dot > 0 ? configured.slice(dot) : "";
      const prefix = `${stem}.batch-`;
      return (
        name.startsWith(prefix) &&
        name.endsWith(ext) &&
        /^[a-f0-9]{64}$/.test(name.slice(prefix.length, ext ? -ext.length : undefined))
      );
    }
    return (
      /^[a-f0-9]{64}$/.test(digest) &&
      (target.pathname.endsWith(`/search-assets/${digest}.bin`) ||
        target.pathname.endsWith(`/search-release-${digest}.json`))
    );
  } catch {
    return false;
  }
}

export interface ResourceRequest {
  url: string;
  /** Stored-byte digest; search script mirrors authenticate their decoded raw bytes. */
  digest: string;
  encoding?: "raw" | ScriptEncoding;
  /** Explicit user-selected files / embedded exports need no network request. */
  source?: Blob | Uint8Array;
  /** false delegates caching to the caller; parallel lets an interactive
   * read use the first authenticated persistent or HTTP-cache result. */
  cache?: boolean | "parallel";
}
const PREFIX = 'airiPayload("';
const SUFFIX = '")';
const decoder = new TextDecoder();
const encoder = new TextEncoder();
export type FilePayloadReader = (
  url: string,
  digest: string,
  signal: AbortSignal,
  encoding?: ScriptEncoding,
) => Promise<Uint8Array>;
let workerFileReader: FilePayloadReader | undefined;
/** A dedicated worker can delegate classic script loading to its owning page.
 * The main-thread provider keeps the normal currentScript integrity contract. */
export function installWorkerFileReader(reader: FilePayloadReader): () => void {
  if (typeof document !== "undefined") throw Error("file bridge may only be installed in a worker");
  if (workerFileReader) throw Error("file bridge already installed");
  workerFileReader = reader;
  return () => {
    if (workerFileReader === reader) workerFileReader = undefined;
  };
}
const decodeBase64 = (value: string): Uint8Array => {
  if (typeof value !== "string") throw Error("本地资源内容不是有效的 Base64 字符串");
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
};
const unwrap = (bytes: Uint8Array): Uint8Array => {
  const text = decoder.decode(bytes).trim();
  if (!text.startsWith(PREFIX) || !text.endsWith(SUFFIX)) throw Error("本地资源文件的封装格式不正确");
  return decodeBase64(text.slice(PREFIX.length, -SUFFIX.length));
};

/* Pair local loads by currentScript. Decoding errors must reject, not strand a
 * Promise. file:// cannot authenticate arbitrary executable script bytes; hashing
 * the canonical envelope authenticates the delivered payload against wrapPayload.
 * Publication audit remains responsible for checking the actual file bytes. */
// Navigation, search and the article runtime can be separate bundles. Route
// through the current script itself: a module-local waiter table would be lost
// when another bundle installs the global envelope callback.
const PAYLOAD_CALLBACK = Symbol.for("airi.payload-script.callback");
type PayloadScript = HTMLScriptElement & { [PAYLOAD_CALLBACK]?: (value: string) => void };
let installed = false;
function installSink(): void {
  if (installed) return;
  installed = true;
  (window as unknown as Record<string, unknown>).airiPayload = (value: string) => {
    const script = document.currentScript as PayloadScript | null;
    script?.[PAYLOAD_CALLBACK]?.(value);
  };
}
function scriptBytes(
  url: string,
  digest: string,
  signal: AbortSignal,
  encoding: ScriptEncoding = "payload-script",
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    installSink();
    const script = document.createElement("script") as PayloadScript;
    let settled = false;
    const finish = (bytes?: Uint8Array, error?: unknown) => {
      if (settled) return;
      settled = true;
      delete script[PAYLOAD_CALLBACK];
      signal.removeEventListener("abort", abort);
      script.onload = script.onerror = null;
      script.remove();
      if (bytes) resolve(bytes);
      else reject(error);
    };
    const abort = () => finish(undefined, signal.reason);
    script[PAYLOAD_CALLBACK] = (value) => {
      delete script[PAYLOAD_CALLBACK];
      // onload follows script execution, but asynchronous digest validation may
      // still be pending. A received payload is not a missing callback.
      script.onload = null;
      try {
        const bytes = decodeBase64(value);
        const integrityBytes =
          encoding === "search-script" ? bytes : encoder.encode(`${PREFIX}${value}${SUFFIX}\n`);
        void validDigestAsync(integrityBytes, digest).then(
          (valid) => (valid ? finish(bytes) : finish(undefined, Error("旁挂载荷校验失败，可重试"))),
          (error) => finish(undefined, error),
        );
      } catch (error) {
        finish(undefined, error);
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    script.onerror = () => finish(undefined, Error(`旁挂载荷载入失败: ${url}`));
    script.onload = () => finish(undefined, Error(`旁挂载荷未返回数据: ${url}`));
    script.src = encoding === "search-script" ? `${url}.js` : url;
    if (encoding === "search-script" && !digest) script.src += `?v=${Date.now()}`;
    try {
      document.head.append(script);
    } catch (error) {
      finish(undefined, error);
    }
  });
}

type Job = { controller: AbortController; consumers: Set<object>; promise: Promise<Uint8Array> };

/** HTTP, classic file payloads and explicit bytes share one contract. Only
 * in-flight work is retained here; decoded cache budgets belong to their owners.
 * Returned buffers are shared read-only; callers must copy before mutation. */
export class ResourceProvider {
  private jobs = new Map<string, Job>();
  private sourceIds = new WeakMap<object, number>();
  private nextSource = 0;
  constructor(private timeoutMs = PUBLIC_CONFIG.reader.search.requestTimeoutMs) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw Error("Invalid resource timeout");
  }
  read(request: ResourceRequest, signal: AbortSignal): Promise<Uint8Array> {
    signal.throwIfAborted();
    const { url, digest, encoding = "raw", source } = request;
    let sourceId = 0;
    if (source instanceof Uint8Array) {
      // Mutable buffers are per-call snapshots, not immutable identities. Reusing
      // their object identity could return stale bytes after an in-place edit.
      sourceId = ++this.nextSource;
    } else if (source) {
      if (!this.sourceIds.has(source)) this.sourceIds.set(source, ++this.nextSource);
      sourceId = this.sourceIds.get(source)!;
    }
    const key = JSON.stringify([url, digest, encoding, sourceId, request.cache]);
    let job = this.jobs.get(key);
    if (job?.controller.signal.aborted) job = undefined;
    if (!job) {
      const controller = new AbortController();
      // Capture mutable explicit bytes before yielding; distinct File objects must
      // not alias a previous in-flight request for the same URL.
      const captured = source instanceof Uint8Array ? source.slice() : source;
      const created: Job = { controller, consumers: new Set(), promise: Promise.resolve(new Uint8Array()) };
      const started = performance.now();
      let phase = "start",
        phaseStarted = started;
      const phases: string[] = [];
      const observe: ResourcePhaseObserver = (value) => {
        if (value === phase) return;
        const now = performance.now();
        phases.push(`${phase}:${Math.round(now - phaseStarted)}`);
        if (phases.length > 8) phases.shift();
        phase = value;
        phaseStarted = now;
      };
      // Keep request identity and the last awaited operation in the message:
      // browser evaluation transports do not preserve custom Error properties.
      const timer = setTimeout(
        () =>
          controller.abort(
            Error(
              `资源请求超时，可重试 [url=${url}; phase=${phase}; elapsedMs=${Math.round(performance.now() - started)}; phaseElapsedMs=${Math.round(performance.now() - phaseStarted)}; priorPhases=${phases.join(",")}; digest=${digest}]`,
            ),
          ),
        this.timeoutMs,
      );
      // Blob reads (or a broken transport) may ignore cancellation. Race explicitly
      // so late completion cannot turn an aborted request into a successful load.
      created.promise = new Promise<Uint8Array>((resolve, reject) => {
        const abort = () => reject(controller.signal.reason);
        controller.signal.addEventListener("abort", abort, { once: true });
        this.bytes(url, digest, encoding, captured, controller.signal, request.cache, observe)
          .then(resolve, reject)
          .finally(() => {
            controller.signal.removeEventListener("abort", abort);
          });
      }).finally(() => {
        clearTimeout(timer);
        if (this.jobs.get(key) === created) this.jobs.delete(key);
      });
      this.jobs.set(key, created);
      job = created;
    }
    const current = job;
    const consumer = {}; // identity per subscription, not per shared AbortSignal
    current.consumers.add(consumer);
    return new Promise((resolve, reject) => {
      const release = () => {
        signal.removeEventListener("abort", abort);
        current.consumers.delete(consumer);
      };
      const abort = () => {
        release();
        reject(signal.reason);
        queueMicrotask(() => {
          if (!current.consumers.size) current.controller.abort(signal.reason);
        });
      };
      signal.addEventListener("abort", abort, { once: true });
      current.promise.then(
        (bytes) => {
          release();
          if (!signal.aborted) resolve(bytes);
        },
        (error) => {
          release();
          reject(error);
        },
      );
    });
  }
  private async bytes(
    url: string,
    digest: string,
    encoding: "raw" | ScriptEncoding,
    source: Blob | Uint8Array | undefined,
    signal: AbortSignal,
    cache: ResourceRequest["cache"],
    observe: ResourcePhaseObserver,
  ): Promise<Uint8Array> {
    signal.throwIfAborted();
    if (!source && encoding !== "raw" && new URL(url).protocol === "file:") {
      if (encoding === "search-script" && !isSearchFileResource(url, digest))
        throw Error("invalid local search resource capability");
      observe("file-script");
      return (workerFileReader ?? scriptBytes)(url, digest, signal, encoding);
    }
    observe(source ? "source-read" : "cache-read");
    const bytes =
      source instanceof Uint8Array
        ? source
        : source
          ? typeof source.arrayBuffer === "function"
            ? new Uint8Array(await source.arrayBuffer())
            : encoder.encode(await source.text())
          : cache === false
            ? await this.fetchUncached(url, digest, signal, observe)
            : await cachedBytes(url, digest, signal, observe, cache === "parallel");
    signal.throwIfAborted();
    observe("source-integrity");
    if (source && !(await validDigestAsync(bytes, digest))) throw Error("本地资源校验失败");
    signal.throwIfAborted();
    observe("payload-decode");
    return encoding === "payload-script" ? unwrap(bytes) : bytes;
  }
  private async fetchUncached(
    url: string,
    digest: string,
    signal: AbortSignal,
    observe: ResourcePhaseObserver,
  ): Promise<Uint8Array> {
    for (const cache of ["force-cache", "reload"] as const) {
      try {
        observe(`fetch:${cache}`);
        const response = await fetch(url, { signal, cache });
        if (!response.ok) {
          if (response.status === 404 || response.status === 410)
            throw new ResourceFailure(`资源读取失败 (${response.status})`, "missing", url);
          throw Error(`资源读取失败 (${response.status})`);
        }
        observe(`body:${cache}`);
        const bytes = new Uint8Array(await response.arrayBuffer());
        observe(`integrity:${cache}`);
        if (!(await validDigestAsync(bytes, digest)))
          throw new ResourceFailure("资源校验失败，可重试", "integrity", url);
        signal.throwIfAborted();
        return bytes;
      } catch (error) {
        signal.throwIfAborted();
        if (cache === "reload") {
          reportResourceFailure(error);
          throw error;
        }
      }
    }
    throw Error("资源读取失败");
  }
}
export const resources = new ResourceProvider();
