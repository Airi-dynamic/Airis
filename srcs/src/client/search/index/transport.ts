import { inflate } from "./inflate";
import { ResourceProvider, resources } from "../../resources/resource-provider";
import { PUBLIC_CONFIG } from "../../../shared/public-config";
export interface Asset {
  file: string;
  digest: string;
  bytes: number;
  rawBytes?: number;
}
export interface Pack {
  file?: string;
  digest?: string;
  bytes: number;
  rawBytes: number;
  parts?: Asset[];
  first: any;
  last: any;
}
type Job = { controller: AbortController; consumers: Set<object>; promise: Promise<any> };
/** One scheduler for every collection; cancellation never poisons another consumer. */
export class SearchTransport {
  private metrics = { decodeMs: 0, parseMs: 0, decodedBytes: 0, maxRawBytes: 0, loads: 0 };
  files = new Map<string, File>();
  private memory = new Map<string, { value: any; size: number; loaded: number }>();
  private size = 0;
  private jobs = new Map<string, Job>();
  private active = 0;
  private queue: Array<() => void> = [];
  private manifests = new ResourceProvider();
  refreshManifests(): void {
    // A new mutable generation must also avoid the byte provider's in-flight
    // deduplication. Immutable authenticated packs keep their shared provider.
    this.manifests = new ResourceProvider();
    for (const key of this.jobs.keys()) {
      if (!key.endsWith('#"manifest"')) continue;
      // Retire the shared read for new requests, without cancelling existing
      // catalog/query consumers. Its completion must not refill the new cache.
      this.jobs.delete(key);
    }
    for (const [key, cached] of this.memory) {
      if (!key.endsWith('#"manifest"')) continue;
      this.memory.delete(key);
      this.size -= cached.size;
    }
  }
  private async slot(signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.active < PUBLIC_CONFIG.reader.search.networkConcurrency) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const start = () => {
        signal.removeEventListener("abort", abort);
        this.active++;
        resolve();
      };
      const abort = () => {
        const i = this.queue.indexOf(start);
        if (i >= 0) this.queue.splice(i, 1);
        reject(signal.reason);
      };
      this.queue.push(start);
      signal.addEventListener("abort", abort, { once: true });
    });
  }
  private async bytes(url: string, digest: string, signal: AbortSignal) {
    const provider = digest ? resources : this.manifests;
    signal.throwIfAborted();
    await this.slot(signal);
    try {
      signal.throwIfAborted();
      return await provider.read(
        {
          url,
          digest,
          source: this.files.get(url),
          encoding: new URL(url).protocol === "file:" ? "search-script" : "raw",
        },
        signal,
      );
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
  load(url: string, signal: AbortSignal, entry?: Pack | Asset, expectedVersion?: string): Promise<any> {
    signal.throwIfAborted();
    const key = url + "#" + (entry?.digest ?? JSON.stringify((entry as Pack)?.parts ?? "manifest"));
    const cached = this.memory.get(key);
    if (cached) {
      this.memory.delete(key);
      // Revalidate only the mutable root between typing bursts. A current
      // site directory can vouch for each unchanged collection by version.
      // There is no polling, and a disconnected tab keeps its last directory.
      const fresh = expectedVersion
        ? cached.value.version === expectedVersion
        : performance.now() - cached.loaded < 5000;
      if (entry || fresh || globalThis.navigator?.onLine === false) {
        this.memory.set(key, cached);
        return Promise.resolve(cached.value);
      }
      this.size -= cached.size;
    }
    let job = this.jobs.get(key);
    if (job?.controller.signal.aborted) {
      this.jobs.delete(key);
      job = undefined;
    }
    if (!job) {
      const controller = new AbortController();
      const created: Job = { controller, consumers: new Set(), promise: Promise.resolve() };
      created.promise = (async () => {
        let raw: Uint8Array;
        let decodeMs = 0;
        const parts = (entry as Pack)?.parts;
        if (parts) {
          const chunks = await Promise.all(
            parts.map(async (part) => {
              const bytes = await this.bytes(new URL(part.file, url).href, part.digest, controller.signal);
              const start = performance.now();
              const value = await inflate(bytes, controller.signal);
              decodeMs += performance.now() - start;
              return value;
            }),
          );
          raw = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
          let offset = 0;
          for (const chunk of chunks) {
            raw.set(chunk, offset);
            offset += chunk.length;
          }
        } else {
          raw = await this.bytes(url, entry?.digest ?? "", controller.signal);
          const start = performance.now();
          if (url.endsWith(".bin")) raw = await inflate(raw, controller.signal);
          decodeMs += performance.now() - start;
        }
        controller.signal.throwIfAborted();
        const jsonStarted = performance.now();
        const value = JSON.parse(new TextDecoder().decode(raw)),
          size = raw.length * 3;
        const metrics = this.metrics;
        metrics.decodeMs += decodeMs;
        metrics.parseMs += performance.now() - jsonStarted;
        metrics.decodedBytes += raw.length;
        metrics.maxRawBytes = Math.max(metrics.maxRawBytes, raw.length);
        metrics.loads++;
        performance.clearMeasures("airi-search:transport");
        performance.measure("airi-search:transport", { start: performance.now(), detail: { ...metrics } });
        if (this.jobs.get(key) === created && size <= PUBLIC_CONFIG.reader.search.memoryBytes / 2) {
          this.memory.set(key, { value, size, loaded: performance.now() });
          this.size += size;
          while (this.size > PUBLIC_CONFIG.reader.search.memoryBytes / 2) {
            const oldest = this.memory.keys().next().value!;
            this.size -= this.memory.get(oldest)!.size;
            this.memory.delete(oldest);
          }
        }
        return value;
      })().finally(() => {
        if (this.jobs.get(key) === created) this.jobs.delete(key);
      });
      job = created;
      this.jobs.set(key, job);
    }
    const current = job;
    const consumer = {};
    current.consumers.add(consumer);
    return new Promise((resolve, reject) => {
      const release = () => {
        signal.removeEventListener("abort", abort);
        current.consumers.delete(consumer);
      };
      const abort = () => {
        release();
        reject(signal.reason);
        // Same-task replacement may immediately subscribe to the immutable load.
        queueMicrotask(() => {
          if (!current.consumers.size) current.controller.abort();
        });
      };
      signal.addEventListener("abort", abort, { once: true });
      current.promise.then(
        (value) => {
          release();
          if (!signal.aborted) resolve(value);
        },
        (error) => {
          release();
          reject(error);
        },
      );
    });
  }
  pack(entry: Pack, base: string, signal: AbortSignal) {
    return this.load(entry.file ? new URL(entry.file, base).href : base, signal, entry);
  }
}
