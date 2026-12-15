/**
 * 源码展示的 tokenization 线程池。
 *
 * 为什么非得是线程：`codeToHast` 同步执行整段分词，同一线程里开再多运行时也只是排队 ——
 * 实测 64 个片段、16 个独立运行时、`Promise.all` 一起发，比串行**慢 4 倍**（0.26×），
 * 因为同步计算不会让出事件循环，多出来的运行时只是抢缓存。符号索引的重投影里要算九万多个
 * 展示产物（三行片段约 1ms、三百行 110ms、九百行 320ms，实测合计约 536s，占一次重投影的
 * 七成），把它摊到别的线程上是这一层唯一真正的加速手段。
 *
 * 路数为什么封顶 32：这一段的瓶颈是内存带宽与缓存，不是核数 —— 每个线程一份独立的
 * Oniguruma WASM 实例与语法表，几路之后就互相把 L2/L3 冲掉。实测加速比（本机 48 核 /
 * 124 GiB，两万件、均值 16.6 行的混合样本）：16 路 12.82×、24 路 **15.18×**、
 * 32 路 14.74×、48 路 12.81×；另一组均值 42 行的样本是 8 路 6.99×、16 路 12.55×、
 * 32 路 14.32×、48 路 12.04×。**峰值是一段平台（24~32），48 路开始回落**，与
 * hardware.mjs 里 bandwidthWorkers／IO_CEILING 记的「上限是带宽的属性、不是 CPU 的属性」
 * 同源。取 32 而不是 24：较重的样本（整文件窗口）峰值更靠右，而平台内两者相差不到 3%。
 * 核特别多的机器上再开也换不来吞吐，所以这是个绝对上限，不随核数增长。
 *
 * 与 navigation-closure-pool.mjs 同一套约定（路数 1 即进程内、失败闩锁、close 收尾），
 * 两处读法一致比各自取巧重要。
 */
import { Worker } from "node:worker_threads";
import { captureTokenizeTask } from "../../execution/workers/capture-task-scheduler.mjs";
import { cpuWorkers, compilerResources } from "../../execution/execution-access.mjs";
import { getReaderCodeRuntime } from "../../../render/code/rehype-reader-code.mjs";
import { deserializeError } from "../../execution/diagnostics.mjs";
import { tokenizeText } from "./code-display-tokenize.mjs";

/** 每线程记账包含 Node、WASM 与已闭合的语法依赖。真实单运行时的 Markdown
 * 闭包诊断 RSS 约 145 MB；这不是最坏峰值，另留 bounded HAST、分词缓冲与其他
 * 语法的余量。按 256 MiB 准入，避免低内存时仅按旧空闲运行时估计过量常驻。 */
export const TOKENIZE_WORKER_BYTES = 256 * 2 ** 20;
/** 实测并行峰值（见文件头）；超过这里再加线程只会变慢。 */
export const TOKENIZE_LANES_LIMIT = 32;
/**
 * 一批的字符预算：按字符而不是条数分批，因为片段体积差三个数量级（三行悬停对九百行文件）。
 * 按条数分批会让某条线程一次领到十几个大文件、其余空转；按字符分批让每批的预计耗时接近，
 * 动态认领才有意义。三行片段约 100 字符，于是小片段一批几十条、大文件一批一条。
 */
const BATCH_CHARS = 8192;
/** 一批最多几条：小片段批太厚会让「等最慢一条」的尾延迟盖过收益。 */
const BATCH_ITEMS = 64;

export function tokenizeLaneCount({ workers, memoryBytes, limit = TOKENIZE_LANES_LIMIT }) {
  if (![workers, memoryBytes, limit].every((value) => Number.isSafeInteger(value) && value >= 1))
    throw Error("invalid tokenize resource budget");
  // 与 navigationWorkerCount 同口径：留 1 GiB 给主线程与页缓存，其余按每线程预算切。
  return Math.max(1, Math.min(workers, limit, Math.floor((memoryBytes - 2 ** 30) / TOKENIZE_WORKER_BYTES)));
}

/** 这台机器该开几路：核数（按内存封顶）与实测峰值取小。 */
export function defaultTokenizeLanes() {
  return tokenizeLaneCount({
    workers: cpuWorkers({ perWorkerBytes: TOKENIZE_WORKER_BYTES }),
    memoryBytes: compilerResources().memoryBytes,
  });
}

/** 按字符预算把待算的片段分成批，顺序不变（结果按下标写回，顺序是调用方的契约）。 */
export function batchTokenizeItems(items) {
  const batches = [];
  let current = [];
  let chars = 0;
  for (const item of items) {
    const size = item.text.length;
    if (current.length && (chars + size > BATCH_CHARS || current.length >= BATCH_ITEMS)) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(item);
    chars += size;
  }
  if (current.length) batches.push(current);
  return batches;
}

export class TokenizePool {
  constructor({ lanes = 1, workerURL = new URL("./code-display-worker.mjs", import.meta.url) } = {}) {
    if (!Number.isSafeInteger(lanes) || lanes < 1) throw Error("invalid tokenize lane count");
    this.lanes = lanes;
    this.workerURL = workerURL;
    this.lanes_ = [];
    /** 空闲线程（可认领）与等线程的调用方。全局一份，见 claim/releaseLane 的注释。 */
    this.idle = [];
    this.waiters = [];
    this.sequence = 0;
    this.failure = null;
    this.closed = false;
    this.initializing = null;
    /** 在飞的批次数，用来决定 unref/ref。 */
    this.inflight = 0;
  }

  async initialize() {
    if (this.lanes_.length || this.lanes === 1) return;
    // 并发调用会同时走到这里：没有这道闩，两条路径各建一套线程，池宽当场翻倍。
    this.initializing ??= this.spawn();
    return this.initializing;
  }

  async spawn() {
    try {
      for (let i = 0; i < this.lanes; i++) {
        const worker = new Worker(this.workerURL, {
          resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 64 },
        });
        const lane = { worker, pending: new Map(), failure: null };
        const fail = (error) => {
          if (lane.failure) return;
          if (lane.current)
            error.details = [
              ...(error.details ?? []),
              {
                stage: "source-tokenization",
                items: lane.current,
              },
            ];
          lane.failure ??= error;
          this.failure ??= error;
          this.inflight -= lane.pending.size;
          for (const item of lane.pending.values()) item.reject(error);
          lane.pending.clear();
          for (const waiter of this.waiters.splice(0)) waiter.reject(error);
          if (!this.inflight) for (const { worker: held } of this.lanes_) held.unref();
        };
        lane.fail = fail;
        worker.on("error", fail);
        worker.on("exit", (code) => {
          if (!this.closed || lane.pending.size) fail(Error(`tokenize worker exited ${code}`));
        });
        worker.on("message", (message) => {
          const item = lane.pending.get(message.id);
          if (!item) return;
          lane.pending.delete(message.id);
          lane.current = null;
          this.inflight--;
          // 空闲线程不持有事件循环：模块级的池被 CLI 与测试共用，漏一次 close 就是挂住不退出。
          // 有活在飞时重新 ref，避免主线程算完就退出、把还没回来的产物丢掉。
          if (!this.inflight) for (const { worker: held } of this.lanes_) held.unref();
          if (message.error) {
            const error = deserializeError(message.error);
            fail(error);
            item.reject(error);
          } else item.resolve(message.artifacts);
        });
        worker.unref();
        this.lanes_.push(lane);
        this.idle.push(lane);
      }
    } catch (error) {
      this.failure = error;
      await Promise.all(this.lanes_.map(({ worker }) => worker.terminate()));
      this.lanes_.length = 0;
      throw error;
    }
  }

  /**
   * 认领一条空闲线程，全都没有就排队。
   *
   * 认领必须**全局**而不是「按批次下标取模」：调用方绝大多数是「一次一件」的
   * `sourceCodeArtifact`（缓存未命中的悬停片段，一次调用就是一批一件），按批下标取模的话
   * 每一批都落在 0 号线上，池里只有一条线程在干活，其余全空。空闲表是池级的一份，
   * 于是并发进来的每个调用各自认领一条，池宽多少就真的是多少路。
   */
  async claim() {
    if (this.failure) throw this.failure;
    if (this.closed) throw Error("tokenize pool is closed");
    if (this.idle.length) return this.idle.pop();
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  releaseLane(lane) {
    if (lane.failure || this.failure || this.closed) return;
    const next = this.waiters.shift();
    if (next) next.resolve(lane);
    else this.idle.push(lane);
  }

  send(lane, items) {
    if (lane.failure) return Promise.reject(lane.failure);
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      lane.pending.set(id, { resolve, reject });
      lane.current = items.map(({ language, text }) => ({ language, characters: text.length }));
      this.inflight++;
      for (const { worker } of this.lanes_) worker.ref();
      try {
        lane.worker.postMessage({ id, items });
      } catch (error) {
        lane.pending.delete(id);
        lane.current = null;
        this.inflight--;
        lane.fail(error);
        reject(error);
      }
    });
  }

  /** 单个片段：`map` 的一件情形，调用方不必自己拆数组。 */
  async tokenize(language, text) {
    return (await this.map([{ language, text }]))[0];
  }

  /**
   * 并行算一批片段，结果按**输入顺序**返回。
   *
   * 顺序是判据不是巧合：产物清单与逐字节摘要比对都按位置读，顺序随调度浮动的话，
   * 「输入未变 ⇒ 产物未变」当场失效。所以写回用的是批的起始下标，不是完成次序。
   */
  async map(items) {
    if (this.closed) throw Error("tokenize pool is closed");
    if (this.failure) throw this.failure;
    if (!items.length) return [];
    if (this.lanes === 1) {
      // 退化路径：进程内单运行时。测试与「只要一条线程」的场合走这里，实现与线程内一致。
      return captureTokenizeTask(async () => {
        const runtime = await getReaderCodeRuntime();
        const serial = [];
        for (const { language, text } of items) serial.push(await tokenizeText(runtime, language, text));
        return serial;
      });
    }
    await this.initialize();
    if (this.failure) throw this.failure;
    const batches = batchTokenizeItems(items);
    const results = new Array(items.length);
    // 动态认领：批次大小按字符预算算过，但大文件仍可能比小片段慢两个数量级，
    // 静态切片会让拿到大文件的线程拖住整轮的墙钟。
    let next = 0;
    let offset = 0;
    const starts = batches.map((batch) => {
      const start = offset;
      offset += batch.length;
      return start;
    });
    const run = async () => {
      while (true) {
        const index = next++;
        if (index >= batches.length) return;
        // Acquire CPU before a lane. A queued batch must not hold a lane
        // needed by an exclusive native collector that owns all graph CPU.
        const artifacts = await captureTokenizeTask(async () => {
          const lane = await this.claim();
          try {
            return await this.send(lane, batches[index]);
          } finally {
            this.releaseLane(lane);
          }
        });
        for (let i = 0; i < artifacts.length; i++) results[starts[index] + i] = artifacts[i];
      }
    };
    // Worker/transport failures latch in fail()/spawn(). A capture owner's
    // cancelled CPU admission must not poison another owner's shared runtime.
    await Promise.all(Array.from({ length: Math.min(this.lanes, batches.length) }, run));
    return results;
  }

  async close() {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = (async () => {
      // 等在飞的批次落地再收线程：半途 terminate 会把已经算完的产物丢掉。
      while (this.inflight) await new Promise((resolve) => setTimeout(resolve, 5));
      // 线程收掉了，还在排队的认领者就永远等不到：让它们立刻失败，而不是挂住调用方。
      for (const waiter of this.waiters.splice(0)) waiter.reject(Error("tokenize pool is closed"));
      await Promise.all(this.lanes_.map(({ worker }) => worker.terminate()));
      this.lanes_.length = 0;
      this.idle.length = 0;
    })();
    return this.closing;
  }
}
