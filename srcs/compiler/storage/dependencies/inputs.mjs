import { lstat, readFile } from "node:fs/promises";
import { lstatSync } from "node:fs";
import { digest } from "../content-identity.mjs";
import { fileStamp, stableTimestamp } from "./file-stamp.mjs";
import { DependencyGraph } from "./dependency-graph.mjs";
import { WorkBudget, settledResults } from "../../execution/work-budget.mjs";
import { fileDigest } from "./file-digest.mjs";

const frozenRecordsByInput = new WeakMap();
const HASH_ONLY_RETAIN_BYTES = 65536;
/** Issued only by the authenticated command capture reader in this process. */
export function certifyFrozenInputRecords(records, issued) {
  frozenRecordsByInput.set(records, issued);
}

// Like a racy index entry, a digest captured within the filesystem timestamp
// window cannot yet be justified by matching stat fields. A later read must
// establish the content after that window, even if the next build starts late.
/** Metadata is only a fast change detector. Full verification bypasses it. */
export class InputSnapshot {
  #frozenRecords;
  constructor(previous = {}, { full = false, dependencyGraph = {}, ioConcurrency = 1 } = {}) {
    this.previous = previous;
    this.#frozenRecords = frozenRecordsByInput.get(previous);
    this.records = {};
    this.bytes = new Map();
    this.inflight = new Map();
    this.full = full;
    // This gate charges one descriptor slot per capture, not a pretend heap
    // estimate. It does not claim to bound the retained snapshot heap.
    this.io = new WorkBudget({ workers: ioConcurrency, memoryBytes: ioConcurrency });
    this.counters = { inputReads: 0, inputBytes: 0, inputHits: 0, inputPeakConcurrency: 0 };
    this.dependencies = new DependencyGraph(this, dependencyGraph);
  }
  async capture(file, needBytes = false, missCodes) {
    // A hash-only reader and a byte consumer may arrive concurrently. Drain the
    // first observation, then satisfy the stronger request. Large hash-only
    // captures load payload bytes only if a consumer subsequently asks for them.
    if (this.inflight.has(file)) {
      const result = await this.inflight.get(file);
      if (!needBytes || result.bytes) return result;
      return this.capture(file, true);
    }
    const frozen = this.records[file] ?? this.previous[file];
    if (!this.full && this.#frozenRecords?.has(frozen) && this.previous[file] === frozen) {
      if (needBytes && !this.bytes.has(file)) {
        const work = this.io
          .run(1, async () => {
            const bytes = await readFile(file);
            if (digest(bytes) !== frozen.hash)
              throw Error("managed frozen input is missing/corrupt: " + file);
            this.bytes.set(file, bytes);
            this.records[file] = frozen;
            this.counters.inputReads++;
            this.counters.inputBytes += bytes.length;
            return { ...frozen, size: bytes.length, bytes };
          })
          .finally(() => this.inflight.delete(file));
        this.inflight.set(file, work);
        return work;
      }
      this.records[file] = frozen;
      this.counters.inputHits++;
      return { ...frozen, size: frozen.size, bytes: this.bytes.get(file) };
    }
    // An already authenticated, stable observation needs one stat, not an
    // asynchronous threadpool round trip plus an admission Promise chain.
    // Check again on EVERY capture (including commit revalidation); watch
    // events and the passage of time never manufacture trust.
    const known = this.records[file] ?? this.previous[file];
    if (
      (!this.full || this.records[file]) &&
      known &&
      (known.stable || (needBytes && this.bytes.has(file))) &&
      (!needBytes || this.bytes.has(file))
    ) {
      const before = lstatSync(file, { bigint: true });
      if (before.isFile() && known.stamp === fileStamp(before)) {
        this.records[file] = known;
        this.counters.inputHits++;
        return { ...known, size: Number(before.size), bytes: this.bytes.get(file) };
      }
    }
    const task = this.io
      .run(
        1,
        () => {
          this.counters.inputPeakConcurrency = this.io.stats.peakActive;
          return this.#capture(file, needBytes);
        },
        { action: "读取构建输入", missCodes },
      )
      .finally(() => {
        if (this.inflight.get(file) === task) this.inflight.delete(file);
      });
    this.inflight.set(file, task);
    return task;
  }
  /** Ordered results with one invocation-wide IO gate. Rejection drains all
   * submitted reads before the caller can dispose or replace its snapshot. */
  captureMany(files, needBytes = false) {
    return settledResults(files.map((file) => this.capture(file, needBytes)));
  }
  async #capture(file, needBytes) {
    const before = await lstat(file, { bigint: true });
    if (!before.isFile())
      throw Object.assign(Error(`input is not a regular file: ${file}`), {
        code: before.isDirectory() ? "EISDIR" : "EINVAL",
      });
    const stamp = fileStamp(before);
    const stable = stableTimestamp(before);
    const known = this.records[file] ?? this.previous[file];
    if (
      (!this.full || this.records[file]) &&
      known?.stamp === stamp &&
      (known.stable || (needBytes && this.bytes.has(file))) &&
      (!needBytes || this.bytes.has(file))
    ) {
      this.records[file] = known;
      this.counters.inputHits++;
      return { ...known, size: Number(before.size), bytes: this.bytes.get(file) };
    }
    // Title/dependency preflights need identity, not a resident copy of every
    // source. Retain small module inputs for an immediate parser request; hash
    // larger inputs through the existing bounded-buffer file reader instead.
    // This is a residency choice, never an input-size admission limit.
    const size = Number(before.size),
      bytes = needBytes || size <= HASH_ONLY_RETAIN_BYTES ? await readFile(file) : undefined,
      hash = bytes ? digest(bytes) : await fileDigest(file, { size });
    if (fileStamp(await lstat(file, { bigint: true })) !== stamp)
      throw Error(`input changed while reading: ${file}`);
    const record = { stamp, hash, stable };
    if (this.records[file] && this.records[file].hash !== record.hash)
      throw Error(`input changed while building: ${file}`);
    this.records[file] = record;
    if (bytes) this.bytes.set(file, bytes);
    else this.bytes.delete(file);
    this.counters.inputReads++;
    this.counters.inputBytes += size;
    return { ...record, size, bytes };
  }
  async hash(file, missCodes) {
    return (await this.capture(file, false, missCodes)).hash;
  }
  async text(file, missCodes) {
    return (await this.capture(file, true, missCodes)).bytes.toString("utf8");
  }
}
