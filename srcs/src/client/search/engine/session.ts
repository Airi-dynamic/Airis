import { hitRangeAt, hitRangeCount } from "./ranges";
import type { SearchEngine, SearchStream } from "./engine";
import type { SearchHit, SearchRequest, SearchResult } from "./types";

const blockKey = (hit: SearchHit) => `${hit.indexUrl}\n${hit.doc?.f}\n${hit.id}`;
export const hitKey = (hit: SearchHit) =>
  `${blockKey(hit)}\n${hitRangeCount(hit) ? hitRangeAt(hit, 0).join(":") : ""}`;
export type SessionCommand =
  { action: "page"; offset: number } | { action: "pause" | "resume" } | { action: "rank"; anchor?: string };

/** One query owns one scan. Page requests never cancel or restart that scan. */
export class SearchSession {
  private hits: SearchHit[] = [];
  private keys = new Set<string>();
  private ends: number[] = [];
  private ranked: SearchHit[] | null = null;
  private offset: number;
  private complete = false;
  private rankRevision = 0;
  private progress = "";
  private error: string | undefined;
  private paused = false;
  private wakes = new Set<() => void>();
  private lastPublish = 0;
  private ready = false;
  private versions: Record<string, string> = {};
  constructor(
    private id: number,
    private request: SearchRequest,
    private deliver: (result: SearchResult) => void,
  ) {
    this.offset = request.offset ?? 0;
  }
  private reindex() {
    let count = 0;
    this.ends = this.hits.map((hit) => (count += hitRangeCount(hit)));
  }
  private get total() {
    return this.ends.at(-1) ?? 0;
  }
  private window(size: number) {
    const result: SearchHit[] = [];
    let lo = 0,
      hi = this.ends.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.ends[mid] <= this.offset) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < this.hits.length && result.length < size; i++) {
      const hit = this.hits[i],
        start = Math.max(0, this.offset - (i ? this.ends[i - 1] : 0));
      for (let j = start; j < hitRangeCount(hit) && result.length < size; j++)
        result.push({ ...hit, packedRanges: undefined, ranges: [hitRangeAt(hit, j)], occurrences: 1 });
    }
    return result;
  }
  private publish(force = false) {
    if (this.paused) return;
    const size = Math.min(this.request.limit ?? 40, 200);
    const pageReady = this.complete || this.total >= this.offset + size;
    if (!force && !this.complete && this.ready === pageReady && performance.now() - this.lastPublish < 50)
      return;
    this.lastPublish = performance.now();
    this.ready = pageReady;
    this.deliver({
      sessionId: this.id,
      hits: this.window(size),
      offset: this.offset,
      total: this.total,
      complete: this.complete,
      rankRevision: this.rankRevision,
      pageReady,
      progress: this.progress,
      error: this.error,
      corpusVersions: this.versions,
    });
  }
  command(command: SessionCommand) {
    if (command.action === "pause") {
      this.paused = true;
      return;
    }
    if (command.action === "resume") {
      this.paused = false;
      for (const wake of [...this.wakes]) wake();
    }
    if (command.action === "page" && Number.isFinite(command.offset))
      this.offset = Math.max(0, Math.min(Math.floor(command.offset), Math.max(0, this.total - 1)));
    if (command.action === "rank" && this.ranked && !this.rankRevision) {
      const size = Math.min(this.request.limit ?? 40, 200),
        anchor = command.anchor;
      this.hits = this.ranked;
      this.ranked = null;
      this.rankRevision = 1;
      this.reindex();
      const split = anchor?.lastIndexOf("\n") ?? -1;
      const block = split < 0 ? "" : anchor!.slice(0, split),
        range = split < 0 ? "" : anchor!.slice(split + 1);
      const group = this.hits.findIndex((hit) => blockKey(hit) === block);
      const hit = this.hits[group];
      const [from, until] = range.split(":").map(Number);
      let occurrence = 0;
      if (hit)
        for (let i = 0; i < hitRangeCount(hit); i++) {
          const next = hitRangeAt(hit, i);
          if (next[0] === from && next[1] === until) {
            occurrence = i;
            break;
          }
        }
      const at = group < 0 ? -1 : (group ? this.ends[group - 1] : 0) + occurrence;
      this.offset = at >= 0 ? Math.floor(at / size) * size : 0;
      this.progress = "已按相关度排序";
    }
    this.publish(true);
  }
  async run(engine: SearchEngine, signal: AbortSignal) {
    const stream: SearchStream = {
      versions: (versions) => {
        this.versions = versions;
      },
      checkpoint: async () => {
        signal.throwIfAborted();
        if (!this.paused) return;
        await new Promise<void>((resolve, reject) => {
          const abort = () => {
            cleanup();
            reject(signal.reason);
          };
          const wake = () => {
            cleanup();
            resolve();
          };
          const cleanup = () => {
            this.wakes.delete(wake);
            signal.removeEventListener("abort", abort);
          };
          this.wakes.add(wake);
          signal.addEventListener("abort", abort, { once: true });
        });
      },
      batch: (batch, progress) => {
        for (const hit of batch) {
          const key = blockKey(hit);
          if (!this.keys.has(key)) {
            this.keys.add(key);
            this.hits.push(hit);
            this.ends.push((this.ends.at(-1) ?? 0) + hitRangeCount(hit));
          }
        }
        this.progress = progress;
        this.publish();
      },
      finish: (ranked) => {
        this.ranked = ranked;
      },
    };
    try {
      const result = await engine.run(this.request, signal, () => {}, stream);
      signal.throwIfAborted();
      this.complete = true;
      this.error = result.error;
      this.progress = result.progress ?? "";
      if (!this.hits.length && this.ranked) {
        this.hits = this.ranked;
        this.reindex();
      }
      this.publish();
    } catch (error) {
      if (!signal.aborted) {
        this.complete = true;
        this.error = (error as Error).message;
        this.publish();
      }
    }
  }
}
