import { batchObservation } from "../../platform/task-adapters.mjs";
/** Execution-only CPU and I/O limits derived from hardware and the active
 * compiler lease. Keep this module outside pure rendering dependencies.
 * CPU admission includes memory estimates; I/O uses a separate queue bound. */
import os from "node:os";
import { planResources } from "../../compiler/execution/resources/resource-plan.mjs";
import { detectHardware } from "./hardware-detection.mjs";
import { installExecutionProvider } from "../../compiler/execution/execution-access.mjs";
import { mapPoolCore } from "../../platform/async-map.mjs";
import { captureExecutionResources } from "../../compiler/execution/workers/capture-task-scheduler.mjs";
let standalonePlan;

function compilerBudget() {
  const owned = captureExecutionResources();
  if (owned) return owned;
  return process.env.AIRI_COMPILER_RESOURCES
    ? JSON.parse(process.env.AIRI_COMPILER_RESOURCES)
    : (standalonePlan ??= planResources(undefined, "auto", detectHardware()));
}

/** Active compiler lease, when this process is part of a coordinated build.
 * Consumers that size retained data (rather than worker pools) need the same
 * memory budget, otherwise a fixed cap becomes the next serial/full-build
 * bottleneck after worker admission has already adapted to the host. */
export function compilerResources() {
  return compilerBudget();
}

/** 这台机器能真正同时跑的线程数。容器里 `availableParallelism` 会按 cgroup 配额缩小，
 *  比 `cpus().length` 更接近真相，所以优先用它。 */
export function cores() {
  return compilerBudget().hardware?.cpu ?? Math.max(1, os.availableParallelism?.() ?? os.cpus().length);
}

/**
 * 按文件并发的上限（读盘、哈希、硬链接、按页读 HTML 这类）。
 *
 * @param items 这一批一共有多少项；少于并发数时没必要开满（开 32 路去处理 3 个文件
 *              只是白建 29 个 Promise）。
 */
export function ioConcurrency(items = Infinity) {
  const plan = compilerBudget();
  return Math.max(1, Math.min(plan.io, items));
}

/**
 * 按核数并发的 CPU 池大小，并按内存预算封顶。
 *
 * @param perWorkerBytes 单个 worker 的峰值常驻内存（调用方最清楚它要装什么）
 * @param items          这一批的项数
 * The top-level lease already reserves host memory. Individual pools must not
 * derive a second, independent share of host RAM.
 */
export function cpuWorkers({ perWorkerBytes = 0, items = Infinity } = {}) {
  const plan = compilerBudget();
  return Math.max(
    1,
    Math.min(
      plan.workers,
      perWorkerBytes > 0 ? Math.floor(plan.memoryBytes / perWorkerBytes) : Infinity,
      items,
    ),
  );
}

/** V8 heap ceiling for a dedicated child, derived from its compiler lease.
 * Other workers and external allocations still consume the remaining budget. */
export function processHeapMb({ share = 0.5 } = {}) {
  if (!Number.isFinite(share) || share <= 0 || share > 1) throw Error("invalid process heap share");
  return Math.max(1, Math.floor((compilerBudget().memoryBytes * share) / 2 ** 20));
}

/** Bound bandwidth-heavy pools separately from CPU and I/O concurrency. */
const BANDWIDTH_CEILING = 8;
export function bandwidthWorkers(items = Infinity) {
  const plan = compilerBudget();
  return Math.max(1, Math.min(BANDWIDTH_CEILING, plan.workers, items));
}

/** Set UV_THREADPOOL_SIZE before spawning children; libuv reads it at startup. */
export function threadpoolSize() {
  return Math.min(1024, Math.max(1, compilerBudget().io));
}

/** Preserve input order and drain the whole batch before reporting failures. */
export async function mapPool(items, limit, worker, { observation } = {}) {
  const list = Array.isArray(items) ? items : [...items];
  const probe = observation || list.length >= 64 ? batchObservation(list.length, observation ?? {}) : null;
  return mapPoolCore(list, limit, worker, { probe });
}
installExecutionProvider(
  Object.freeze({ compilerResources, ioConcurrency, cpuWorkers, mapPool, bandwidthWorkers }),
);
