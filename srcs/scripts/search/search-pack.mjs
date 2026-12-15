/** Byte-sized, independently compressed immutable packs, ordinary GET only.
 *
 * 压缩走**异步** zlib 而不是 `gzipSync`：异步那条路把 deflate 放到 libuv 线程池上跑，
 * 于是一个集合里的几百个包真的在多个核上同时压，而主线程同时还能继续算下一批。
 * 这不需要 worker_threads —— 压缩本来就是 C++ 侧的活，JS 只在两头搬字节。
 * （线程池默认只有 4 条，构建编排者按核数抬高 UV_THREADPOOL_SIZE，见 hardware.mjs。）
 *
 * 并行不得改变产物：同样的参数下 `gzip` 与 `gzipSync` 是同一份 deflate 实现，字节相同；
 * 而**顺序**由结构保证 —— 各组的结果先按组下标收齐再拼接，组内二分仍是先左后右。
 * 包的文件名是内容摘要，写盘顺序无关；但 manifest 里的包序决定客户端的读取范围，
 * 一旦随调度浮动，整份索引的字节就跟着浮动。
 */
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { buildPerformance } from "../build-performance.mjs";
import { cpuWorkers } from "../../compiler/execution/execution-access.mjs";
import { WorkBudget, settledResults } from "../../compiler/execution/work-budget.mjs";

const deflate = promisify(gzip);
let sharedBudget, budgetKey;
function compressionBudget() {
  const plan = process.env.AIRI_COMPILER_RESOURCES ? JSON.parse(process.env.AIRI_COMPILER_RESOURCES) : null;
  const limits = {
    workers: plan?.compression ?? Math.min(8, cpuWorkers()),
    memoryBytes: plan ? Math.floor(plan.memoryBytes / 4) : 512 * 2 ** 20,
  };
  const key = JSON.stringify(limits);
  if (budgetKey !== key) {
    if (sharedBudget?.active || sharedBudget?.queue.length)
      throw Error("cannot change an active compression budget");
    sharedBudget = new WorkBudget(limits);
    budgetKey = key;
  }
  return sharedBudget;
}

export function packWriter(
  directory,
  {
    budget = compressionBudget(),
    onWork = () => {},
    writeResource = ({ file, bytes }) => writeFile(path.join(directory, file), bytes),
    signal,
    compressionCache,
    rewritingPack = false,
  } = {},
) {
  const { searchPackMaxBytes: limit, searchPackTargetBytes: target } = buildPerformance;
  const groupsInFlight = new Map(),
    emitted = new Map();
  const compress = async (raw, identity) => {
    signal?.throwIfAborted();
    const compute = async () => {
      onWork({ searchCompressionTasks: 1, searchCompressionBytes: raw.length });
      signal?.throwIfAborted();
      return deflate(raw, { level: 6 });
    };
    const compressed = compressionCache
      ? await compressionCache.encode(
          raw,
          compute,
          `gzip/6:${identity ?? createHash("sha256").update(raw).digest("hex")}`,
          () => onWork({ searchCompressionCacheHits: 1, searchCompressionCacheBytes: raw.length }),
        )
      : await compute();
    signal?.throwIfAborted();
    return compressed;
  };
  const emit = async (raw, compressed) => {
    const bytes = compressed ?? (await compress(raw));
    const digest = createHash("sha256").update(bytes).digest("hex");
    const file = `search-assets/${digest}.bin`;
    if (!emitted.has(digest))
      emitted.set(
        digest,
        Promise.resolve()
          .then(() => {
            signal?.throwIfAborted();
            return writeResource({ file, digest, bytes });
          })
          .then(() => {
            signal?.throwIfAborted();
            onWork({ searchPackWrites: 1 });
            return { file, digest, bytes: bytes.length, rawBytes: raw.length };
          }),
      );
    return emitted.get(digest);
  };
  const pack = async (raw, compressed) => {
    if (compressed.length <= limit) return emit(raw, compressed);
    // A giant logical row already holds one admission reservation. Compress its
    // slices sequentially, rather than spawning an unbounded nested native pool.
    const parts = [];
    for (let i = 0; i < raw.length; i += limit - 128)
      parts.push(await emit(raw.subarray(i, i + limit - 128)));
    return { parts, bytes: parts.reduce((n, p) => n + p.bytes, 0), rawBytes: raw.length };
  };
  return async (rows, key, { postings = false } = {}) => {
    signal?.throwIfAborted();
    // A single base64 posting list compresses less than duplicated visible
    // prefixes. Leave room for dense terms so ordinary groups fit on the
    // first attempt instead of splitting into two half-size requests.
    const trialBytes = postings ? Math.floor((target * 8) / 5) : target * 2;
    /* 组内的二分是顺序的（切不切取决于压完多大），但**组与组之间互不相干**：
       先按字节预算切出全部组，再并行压，最后按组下标拼回去。 */
    const flush = async (group) => {
      if (!group.length) return [];
      const bytes = group.reduce((sum, entry) => sum + entry.bytes, group.length + 1);
      const packed = await budget.run(bytes * 3 + 2 ** 20, async () => {
        signal?.throwIfAborted();
        // Allocate only admitted group buffers. Reuse encoded row bytes across
        // splits; neither giant UTF-16 joins nor per-row hash re-encodings remain.
        // This reservation excludes the caller's retained IR/encoded rows and
        // therefore is not a claim to cap the entire process RSS.
        const raw = Buffer.allocUnsafe(bytes);
        raw[0] = 91;
        let offset = 1;
        for (let i = 0; i < group.length; i++) {
          if (i) raw[offset++] = 44;
          raw.set(group[i].encoded, offset);
          offset += group[i].bytes;
        }
        raw[offset] = 93;
        const identity = createHash("sha256").update(raw).digest("hex");
        if (!groupsInFlight.has(identity))
          groupsInFlight.set(
            identity,
            (async () => {
              const compressed = await compress(raw, identity);
              if (group.length > 1 && compressed.length > (rewritingPack ? limit : target)) return null;
              return pack(raw, compressed);
            })(),
          );
        return groupsInFlight.get(identity);
      });
      if (!packed) {
        const middle = Math.ceil(group.length / 2);
        const halves = await settledResults([flush(group.slice(0, middle)), flush(group.slice(middle))]);
        return halves.flat();
      }
      return [
        {
          ...packed,
          first: key(group[0].row),
          last: key(group.at(-1).row),
          count: group.length,
        },
      ];
    };
    // Start compressing completed groups while later rows are still encoded.
    // Keeping only a bounded number of groups in flight also avoids retaining
    // every encoded row of a large collection until serialization finishes.
    const groups = [];
    const maxPending = Math.max(1, budget.workers * 2);
    let joined = 0,
      backpressureWaits = 0;
    const submit = async (ready) => {
      if (!ready.length) return;
      const job = flush(ready);
      // A later validation/serialization error must not leave an early native
      // writer rejection unobserved before the final drain below.
      void job.catch(() => {});
      groups.push(job);
      if (groups.length - joined >= maxPending) {
        backpressureWaits++;
        await groups[joined++];
      }
    };
    let group = [],
      size = 0,
      countedRows = 0,
      countedBytes = 0;
    const flushWork = () => {
      if (!countedRows) return;
      onWork({ searchRowsSerialized: countedRows, searchJsonBytes: countedBytes });
      countedRows = 0;
      countedBytes = 0;
    };
    try {
      for (const row of rows) {
        // Compiler projections are immutable JSON data, not executable toJSON
        // hooks. Encoding once serves sizing AND every recursive split.
        if (row && typeof row.toJSON === "function") throw Error("search rows must be plain JSON data");
        const encoded = Buffer.from(JSON.stringify(row)),
          bytes = encoded.length;
        countedRows++;
        countedBytes += bytes;
        if (countedRows === 4096) flushWork();
        signal?.throwIfAborted();
        group.push({ row, encoded, bytes });
        size += bytes;
        // Bound the uncompressed trial group near the compressed target. The
        // old 4x threshold repeatedly deflated large parents only to split
        // them, doing work that never appeared in an emitted pack.
        // Rewrites are already grouped by an accepted pack. A small edit
        // crossing the trial size must not strand its final rows in a
        // separate fetch forever. Split a growing group by halves instead.
        if (rewritingPack && size >= 2 * trialBytes && group.length > 1) {
          await submit(group.splice(0, Math.ceil(group.length / 2)));
          size = group.reduce((sum, item) => sum + item.bytes, 0);
        } else if (!rewritingPack && size >= trialBytes) {
          await submit(group);
          group = [];
          size = 0;
        }
      }
      flushWork();
      await submit(group);
      onWork({ searchPackBackpressureWaits: backpressureWaits });
      return (await settledResults(groups)).flat();
    } finally {
      // Cancelled/failed generations cannot clean staging until every
      // previously admitted resource writer has settled.
      await Promise.allSettled(groups);
    }
  };
}
