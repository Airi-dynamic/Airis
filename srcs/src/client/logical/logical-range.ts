import { readShardContent } from "../reading/windows/shard-content";
import { SharedReads } from "../resources/shared-read";
import {
  checkLogicalRangePage,
  logicalRangeRefValid,
  logicalRangeRows,
  logicalRangeExtent,
  logicalRangeByExtent,
  readInlineLogicalRange,
} from "../../shared/logical/logical-range.mjs";
import { portableIndexCodec } from "../../shared/search/index-codec.mjs";
import { payloadDirectoryFromPage, type PayloadDirectory } from "../resources/payload-directory";

export type LogicalRangeRef = {
  file: string;
  digest: string;
  count: number;
  extent: number;
  inline?: LogicalRangePage<unknown>;
};
type Row<T> = { value: T; extent: number };
export type LogicalRangePage<T> = {
  version: 1;
  kind: "logical-range";
  count: number;
  extent: number;
  rows?: Row<T>[];
  children?: LogicalRangeRef[];
  source?: LogicalRangeRef;
  mask?: string;
};
type Page<T> = LogicalRangePage<T>;
type PageObservation = (phase: "inline" | "cached" | "local" | "transport", durationMs: number) => void;
export function isLogicalRangeRef(value: unknown): value is LogicalRangeRef {
  return logicalRangeRefValid(value);
}

/** One byte budget shared by all logical directories, including text fields.
 * Content addresses can be reused across roots without mixing generations. */
export class LogicalRangeCache {
  private entries = new Map<string, { page: unknown; bytes: number }>();
  private bytes = 0;
  constructor(private maximumBytes = 2 * 1024 ** 2) {}
  get<T>(digest: string): Page<T> | undefined {
    return this.getValue<Page<T>>(digest);
  }
  getValue<T>(digest: string): T | undefined {
    const entry = this.entries.get(digest);
    if (!entry) return;
    this.entries.delete(digest);
    this.entries.set(digest, entry);
    return entry.page as T;
  }
  put<T>(digest: string, page: Page<T>, bytes: number): void {
    this.putValue(digest, page, bytes);
  }
  putValue<T>(digest: string, page: T, bytes: number): void {
    const previous = this.entries.get(digest);
    if (previous) this.bytes -= previous.bytes;
    this.entries.delete(digest);
    if (bytes > this.maximumBytes) return;
    this.entries.set(digest, { page, bytes });
    this.bytes += bytes;
    while (this.bytes > this.maximumBytes) {
      const key = this.entries.keys().next().value!;
      this.bytes -= this.entries.get(key)!.bytes;
      this.entries.delete(key);
    }
  }
  clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }
}
export const logicalDirectoryCache = new LogicalRangeCache();
const pendingPages = new SharedReads<{ page: Page<unknown>; bytes: number }>();
const inlinePages = new WeakSet<LogicalRangeRef>();
const checkedPages = new WeakSet<Page<unknown>>();

/** Decoded pages are immutable. A different parent must still agree with the
 * page's aggregate, but revisiting it need not enumerate every child again. */
function checkedPage<T>(page: Page<T>, ref: LogicalRangeRef): Page<T> {
  if (!checkedPages.has(page)) {
    checkLogicalRangePage(page, ref);
    checkedPages.add(page);
  } else if (page.count !== ref.count || page.extent !== ref.extent) throw Error("逻辑目录与版本引用不一致");
  return page;
}
addEventListener("pagehide", () => logicalDirectoryCache.clear());

/** A session is bound to one immutable root. Every descent verifies aggregate
 * coordinates and uses the ordinary authenticated HTTP/file payload channel.
 * No parent or all-record table is constructed. Cache eviction drops decoded
 * pages; callers retain only the active traversal path and requested values. */
export class LogicalRange<T> {
  private transportDirectory: PayloadDirectory | null;
  constructor(
    readonly root: LogicalRangeRef,
    private base = typeof document === "undefined" ? location.href : document.baseURI,
    private cache = logicalDirectoryCache,
    private directory: PayloadDirectory | null = payloadDirectoryFromPage(),
    private localPage?: (ref: LogicalRangeRef, signal: AbortSignal) => Promise<Page<T> | null>,
    private wholePacks = false,
  ) {
    if (!isLogicalRangeRef(root)) throw Error("逻辑目录引用无效");
    // The physical product publishes this metadata tree's own pages directly.
    // Following its authenticated child references must not first search the
    // body directory. Keep the directory for revised roots, whose pages can
    // belong to packs; localPage supplies derived pages before any network read.
    this.transportDirectory = this.directory?.directRange(root.digest, this.base) ? null : this.directory;
  }
  /** Pure access to already authenticated pages. Presentation can traverse a
   * prepared frontier without introducing a promise boundary into a gesture. */
  peek(ref: LogicalRangeRef): Page<T> | undefined {
    if (ref.inline) {
      if (!inlinePages.has(ref)) {
        readInlineLogicalRange(ref, portableIndexCodec.digest);
        inlinePages.add(ref);
        checkedPages.add(ref.inline);
      }
      return ref.inline as Page<T>;
    }
    const known = this.cache.get<T>(ref.digest);
    if (known) return checkedPage(known, ref);
  }
  async page(ref: LogicalRangeRef, signal: AbortSignal, observe?: PageObservation): Promise<Page<T>> {
    const started = observe ? performance.now() : 0;
    signal.throwIfAborted();
    const known = this.peek(ref);
    if (known) {
      observe?.(ref.inline ? "inline" : "cached", performance.now() - started);
      return known;
    }
    const local = this.localPage && (await this.localPage(ref, signal));
    if (local) {
      checkedPage(local, ref);
      this.cache.put(ref.digest, local, JSON.stringify(local).length * 2);
      observe?.("local", performance.now() - started);
      return local;
    }
    const url = new URL(ref.file, this.base).href;
    const decoded = await pendingPages.read(
      JSON.stringify([url, ref.digest, this.transportDirectory?.identity]),
      signal,
      async (shared) => {
        const text = await readShardContent(
          url,
          ref.digest,
          shared,
          this.transportDirectory,
          "parallel",
          this.wholePacks,
        );
        shared.throwIfAborted();
        const page = checkedPage(JSON.parse(text) as Page<unknown>, ref),
          bytes = text.length * 2;
        // The completed decode belongs to the byte cache even when this
        // viewport is replaced before its outer subscription resumes.
        this.cache.put(ref.digest, page, bytes);
        return { page, bytes };
      },
    );
    const page = decoded.page as Page<T>;

    checkedPage(page, ref);
    this.cache.put(ref.digest, page, decoded.bytes);
    observe?.("transport", performance.now() - started);
    return page;
  }
  revised(root: LogicalRangeRef): LogicalRange<T> {
    return new LogicalRange(root, this.base, this.cache, this.directory, this.localPage, this.wholePacks);
  }
  /** Resolve a prepared ordinal without IO or a promise turn. Only its
   * authenticated path is read; a missing page remains missing. */
  prepared(
    ordinal: number,
    leaf?: (page: Page<T>) => void,
  ): { ordinal: number; start: number; extent: number; value: T } | undefined {
    if (!Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal >= this.root.count)
      throw Error("逻辑记录位置超出范围");
    let ref = this.root,
      local = ordinal,
      start = 0,
      hidden = false;
    for (;;) {
      const page = this.peek(ref);
      if (!page) return;
      if (page.source) {
        ref = page.source;
        hidden = true;
        continue;
      }
      if (page.children) {
        for (const child of page.children) {
          if (local < child.count) {
            ref = child;
            break;
          }
          local -= child.count;
          if (!hidden) start += child.extent;
        }
      } else {
        for (let at = 0; at < local; at++) if (!hidden) start += page.rows![at].extent;
        const row = page.rows![local];
        leaf?.(page);
        return { ordinal, start, extent: hidden ? 0 : row.extent, value: row.value };
      }
    }
  }
  async prefix(ordinal: number, signal: AbortSignal): Promise<number> {
    if (!Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal > this.root.count)
      throw Error("逻辑前缀位置超出范围");
    if (ordinal === this.root.count) return this.root.extent;
    for await (const row of this.range(ordinal, ordinal + 1, signal)) return row.start;
    throw Error("逻辑前缀记录不存在");
  }
  extent(from: number, to: number, signal: AbortSignal): Promise<number> {
    return logicalRangeExtent(this.root, (ref: LogicalRangeRef) => this.page(ref, signal), from, to, signal);
  }
  async *range(
    from: number,
    to: number,
    signal: AbortSignal,
    options: { prefetch?: boolean | 4; observe?: PageObservation } = {},
  ): AsyncGenerator<{ ordinal: number; start: number; extent: number; value: T }> {
    if (options.prefetch !== 4 || from !== 0 || to !== this.root.count) {
      yield* logicalRangeRows(this.root, (ref: LogicalRangeRef) => this.page(ref, signal, options.observe), {
        from,
        to,
        signal,
        prefetch: options.prefetch === true,
      });
      return;
    }
    // A complete recipe may prepare its next declared instruction pages.
    // Only four page subscriptions run, including the current demand read;
    // completed pages belong to the ordinary byte cache, not this traversal.
    const task = new AbortController(),
      lifetime = AbortSignal.any([signal, task.signal]);
    type Job = {
      ref: LogicalRangeRef;
      promise: Promise<Page<T>>;
      resolve: (page: Page<T>) => void;
      reject: (reason: unknown) => void;
    };
    const pending = new Map<string, Job>(),
      waiting: Job[] = [],
      active = new Set<Promise<Page<T>>>(),
      cancelWaiting = () => {
        for (const job of waiting.splice(0)) {
          pending.delete(job.ref.digest);
          job.reject(lifetime.reason);
        }
      },
      pump = () => {
        while (!lifetime.aborted && active.size < 4 && waiting.length) {
          const job = waiting.shift()!,
            reading = this.page(job.ref, lifetime, options.observe);
          active.add(reading);
          void reading.then(job.resolve, job.reject).finally(() => {
            pending.delete(job.ref.digest);
            active.delete(reading);
            pump();
          });
        }
      },
      prepare = async (ref: LogicalRangeRef, demand = false): Promise<Page<T>> => {
        lifetime.throwIfAborted();
        const cached = this.peek(ref);
        if (cached) return Promise.resolve(cached);
        let job = pending.get(ref.digest);
        if (!job) {
          let resolve!: Job["resolve"], reject!: Job["reject"];
          const promise = new Promise<Page<T>>((accept, decline) => {
            resolve = accept;
            reject = decline;
          });
          // A speculative sibling has no detached error channel. Its actual
          // consumer keeps the ordinary authenticated demand-read contract.
          void promise.catch(() => {});
          job = { ref, promise, resolve, reject };
          pending.set(ref.digest, job);
          waiting.push(job);
        }
        const queued = demand ? waiting.indexOf(job) : -1;
        if (queued > 0) waiting.unshift(waiting.splice(queued, 1)[0]);
        pump();
        return job.promise;
      };
    lifetime.addEventListener("abort", cancelWaiting, { once: true });
    try {
      yield* logicalRangeRows(
        this.root,
        async (ref: LogicalRangeRef) => {
          const page = await prepare(ref, true);
          for (const child of page.children ?? []) void prepare(child).catch(() => {});
          return page;
        },
        { from, to, signal: lifetime },
      );
    } finally {
      task.abort();
      cancelWaiting();
      lifetime.removeEventListener("abort", cancelWaiting);
      await Promise.allSettled(active);
    }
  }
  async get(ordinal: number, signal: AbortSignal): Promise<T> {
    for await (const row of this.range(ordinal, ordinal + 1, signal)) return row.value;
    throw Error("逻辑记录不存在");
  }
  /** Delivery leaves can carry the shared preparation closure of their rows.
   * Return that same authenticated leaf, without a second discovery directory. */
  async getWithPage(ordinal: number, signal: AbortSignal): Promise<{ value: T; page: Page<T> }> {
    if (!Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal >= this.root.count)
      throw Error("逻辑记录位置超出范围");
    let ref = this.root,
      local = ordinal;
    for (;;) {
      const page = await this.page(ref, signal);
      if (page.source) {
        ref = page.source;
        continue;
      }
      if (!page.children) return { value: page.rows![local].value, page };
      for (const child of page.children) {
        if (local < child.count) {
          ref = child;
          break;
        }
        local -= child.count;
      }
    }
  }
  async *byExtent(from: number, to: number, signal: AbortSignal, reverse = false, observe?: PageObservation) {
    yield* logicalRangeByExtent(
      this.root,
      (ref: LogicalRangeRef) => this.page(ref, signal, observe),
      from,
      to,
      signal,
      reverse,
    );
  }
  /** Select by an additive component coordinate without loading preceding rows. */
  async locate(
    position: number,
    signal: AbortSignal,
  ): Promise<{ ordinal: number; start: number; extent: number; offset: number; value: T }> {
    if (!Number.isFinite(position) || position < 0 || position >= this.root.extent)
      throw Error("逻辑位置超出范围");
    let ref = this.root,
      ordinal = 0,
      start = 0,
      local = position;
    for (;;) {
      const page = await this.page(ref, signal);
      if (page.children) {
        let next: LogicalRangeRef | undefined,
          prefix = 0;
        for (const child of page.children) {
          if (local < prefix + child.extent) {
            next = child;
            local -= prefix;
            // A parent sum and the subtraction into its child can round in
            // opposite directions. Keep the selected point inside that child.
            if (local >= child.extent)
              local = child.extent - Math.max(Number.MIN_VALUE, child.extent * Number.EPSILON);
            break;
          }
          prefix += child.extent;
          start += child.extent;
          ordinal += child.count;
        }
        if (!next) throw Error("逻辑目录位置缺失");
        ref = next;
      } else {
        let prefix = 0;
        for (const row of page.rows!) {
          // Match the authenticated page's local aggregate order. Adding each
          // row to the document prefix can leave floating-point gaps at page
          // boundaries even though every child aggregate is correct.
          if (local < prefix + row.extent) {
            const offset = local - prefix;
            return {
              ordinal,
              start,
              extent: row.extent,
              offset:
                offset < row.extent
                  ? offset
                  : row.extent - Math.max(Number.MIN_VALUE, row.extent * Number.EPSILON),
              value: row.value,
            };
          }
          prefix += row.extent;
          start += row.extent;
          ordinal++;
        }
        throw Error("逻辑叶位置缺失");
      }
    }
  }
}

export async function* logicalText(
  range: LogicalRange<string>,
  from: number,
  to: number,
  signal: AbortSignal,
  prefetch = false,
): AsyncGenerator<string> {
  if (
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(to) ||
    from < 0 ||
    to < from ||
    to > range.root.extent
  )
    throw Error("逻辑文本范围无效");
  if (from === to) return;
  // Full immutable fields already identify every row. Partial fields descend
  // once by extent; neither path needs two preliminary endpoint descents.
  const rows =
    from === 0 && to === range.root.extent
      ? range.range(0, range.root.count, signal, { prefetch })
      : range.byExtent(from, to, signal);
  for await (const row of rows) {
    if (typeof row.value !== "string" || row.value.length !== row.extent) throw Error("逻辑文本长度不一致");
    yield row.value.slice(Math.max(0, from - row.start), Math.min(row.extent, to - row.start));
  }
}
