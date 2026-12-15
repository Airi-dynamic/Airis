import {
  resources,
  isSearchFileResource,
  type ScriptEncoding,
  type FilePayloadReader,
} from "./resource-provider";
import { PUBLIC_CONFIG } from "../../shared/public-config";

type Request =
  | { op: "read"; id: number; url: string; digest: string; encoding?: ScriptEncoding }
  | { op: "cancel"; id: number };
type Reply = { id: number; bytes: Uint8Array } | { id: number; error: string } | { closed: true };
const identity = (id: unknown): id is number => Number.isSafeInteger(id) && (id as number) > 0;
const validTarget = (url: unknown, digest: unknown, encoding: unknown = "payload-script"): url is string => {
  if (typeof url !== "string" || typeof digest !== "string") return false;
  if (encoding === "search-script") return isSearchFileResource(url, digest);
  if (encoding !== "payload-script") return false;
  if (!/^[a-f0-9]{64}$/.test(digest)) return false;
  try {
    const target = new URL(url);
    return (
      target.protocol === "file:" &&
      !target.search &&
      !target.hash &&
      (target.pathname.endsWith(`/${digest}.bin`) ||
        target.pathname.endsWith(`/symbol-packs/${digest}.js`) ||
        target.pathname.endsWith(`/symbol-records/${digest}.js`))
    );
  } catch {
    return false;
  }
};

/** Dedicated MessagePort: resource replies must never enter the search query
 * handler (which intentionally cancels its previous query on a new request).
 * Only addressed payloads and configured search catalogs are capabilities of this channel. */
export class FileResourceHost {
  private jobs = new Map<
    number,
    { request: Extract<Request, { op: "read" }>; controller: AbortController }
  >();
  private queue: number[] = [];
  private active = 0;
  private closed = false;
  constructor(
    private port: MessagePort,
    private read: FilePayloadReader = (url, digest, signal, encoding = "payload-script") =>
      resources.read({ url, digest, encoding }, signal),
    private concurrency = PUBLIC_CONFIG.reader.search.networkConcurrency,
    private maxPending = 256,
  ) {
    if (![concurrency, maxPending].every((n) => Number.isSafeInteger(n) && n > 0))
      throw Error("invalid resource channel budget");
    port.addEventListener("message", this.message);
    port.addEventListener("messageerror", this.dispose);
    port.start();
  }
  private reply(value: Reply, transfer: Transferable[] = []) {
    if (!this.closed) this.port.postMessage(value, transfer);
  }
  private message = ({ data }: MessageEvent<Request>) => {
    if (this.closed || !data || !identity(data.id)) return;
    if (data.op === "cancel") {
      this.jobs.get(data.id)?.controller.abort(Error("resource consumer cancelled"));
      this.jobs.delete(data.id);
      const at = this.queue.indexOf(data.id);
      if (at !== -1) this.queue.splice(at, 1);
      return;
    }
    if (data.op !== "read") return;
    if (this.jobs.has(data.id)) return; // duplicate transport delivery is idempotent
    if (!validTarget(data.url, data.digest, data.encoding)) {
      this.reply({ id: data.id, error: "invalid local resource capability" });
      return;
    }
    if (this.jobs.size >= this.maxPending) {
      this.reply({ id: data.id, error: "local resource queue exceeds budget" });
      return;
    }
    const request = { ...data },
      controller = new AbortController();
    this.jobs.set(data.id, { request, controller });
    this.queue.push(data.id);
    this.pump();
  };
  private pump() {
    while (!this.closed && this.active < this.concurrency && this.queue.length) {
      const id = this.queue.shift()!,
        job = this.jobs.get(id);
      if (!job) continue;
      this.active++;
      void Promise.resolve()
        .then(() => {
          job.controller.signal.throwIfAborted();
          return new Promise<Uint8Array>((resolve, reject) => {
            const signal = job.controller.signal;
            const abort = () => reject(signal.reason);
            signal.addEventListener("abort", abort, { once: true });
            Promise.resolve()
              .then(() => {
                signal.throwIfAborted();
                return this.read(job.request.url, job.request.digest, signal, job.request.encoding);
              })
              .then(resolve, reject)
              .finally(() => signal.removeEventListener("abort", abort));
          });
        })
        .then(
          (bytes) => {
            if (job.controller.signal.aborted || this.closed) return;
            // Providers return shared read-only buffers. Transfer an owned copy;
            // detaching a shared cache buffer would corrupt other page consumers.
            const copy = new Uint8Array(bytes);
            this.reply({ id, bytes: copy }, [copy.buffer]);
          },
          (error) => {
            if (!job.controller.signal.aborted)
              this.reply({ id, error: error instanceof Error ? error.message : String(error) });
          },
        )
        .catch(() => this.dispose())
        .finally(() => {
          if (this.jobs.get(id) === job) this.jobs.delete(id);
          this.active--;
          this.pump();
        });
    }
  }
  dispose = () => {
    if (this.closed) return;
    try {
      this.reply({ closed: true });
    } catch {
      /* a broken port still needs cleanup */
    }
    this.closed = true;
    for (const job of this.jobs.values()) job.controller.abort(Error("resource channel closed"));
    this.jobs.clear();
    this.queue = [];
    this.port.removeEventListener("message", this.message);
    this.port.removeEventListener("messageerror", this.dispose);
    this.port.close();
  };
}

export class FileResourceClient {
  private next = 0;
  private closed = false;
  private pending = new Map<number, { finish: (bytes?: Uint8Array, error?: unknown) => void }>();
  constructor(
    private port: MessagePort,
    private timeoutMs = PUBLIC_CONFIG.reader.search.requestTimeoutMs,
  ) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw Error("invalid resource channel timeout");
    port.addEventListener("message", this.message);
    port.addEventListener("messageerror", this.dispose);
    port.start();
  }
  private message = ({ data }: MessageEvent<Reply>) => {
    if (data && "closed" in data && data.closed) {
      this.dispose();
      return;
    }
    if (!data || !("id" in data) || !identity(data.id)) return;
    const job = this.pending.get(data.id);
    if (!job) return;
    if ("bytes" in data && data.bytes instanceof Uint8Array) job.finish(data.bytes);
    else
      job.finish(
        undefined,
        Error(
          "error" in data && typeof data.error === "string" ? data.error : "invalid resource channel reply",
        ),
      );
  };
  readonly read: FilePayloadReader = (url, digest, signal, encoding = "payload-script") => {
    signal.throwIfAborted();
    if (this.closed) return Promise.reject(Error("resource channel closed"));
    if (this.pending.size >= 256) return Promise.reject(Error("resource client queue exceeds budget"));
    if (!validTarget(url, digest, encoding))
      return Promise.reject(Error("invalid local resource capability"));
    const id = ++this.next;
    if (!identity(id)) return Promise.reject(Error("resource channel identity exhausted"));
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (bytes?: Uint8Array, error?: unknown) => {
        if (settled) return;
        settled = true;
        this.pending.delete(id);
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        if (bytes) resolve(bytes);
        else reject(error);
      };
      const cancel = (reason: unknown) => {
        finish(undefined, reason);
        try {
          this.port.postMessage({ op: "cancel", id });
        } catch {
          /* owner may already be closed */
        }
      };
      const abort = () => cancel(signal.reason);
      const timer = setTimeout(() => cancel(Error("local resource channel timeout")), this.timeoutMs);
      this.pending.set(id, { finish });
      signal.addEventListener("abort", abort, { once: true });
      try {
        this.port.postMessage({ op: "read", id, url, digest, encoding });
      } catch (error) {
        finish(undefined, error);
      }
    });
  };
  dispose = () => {
    if (this.closed) return;
    this.closed = true;
    for (const [id, job] of this.pending) {
      try {
        this.port.postMessage({ op: "cancel", id });
      } catch {
        /* port may already be closed */
      }
      job.finish(undefined, Error("resource channel closed"));
    }
    this.port.removeEventListener("message", this.message);
    this.port.removeEventListener("messageerror", this.dispose);
    this.port.close();
  };
}
