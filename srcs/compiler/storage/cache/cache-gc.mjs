import { AsyncLocalStorage } from "node:async_hooks";
import { withTask, progressEnabled } from "../../../platform/task-progress.mjs";
const observation = new AsyncLocalStorage();
function checked(file) {
  const value = observation.getStore();
  if (value && ++value.checked % 256 === 0) value.progress.update({ completed: value.checked, object: file });
}
function stage(detail, total = null) {
  const value = observation.getStore();
  if (value) {
    value.checked = 0;
    value.progress.update({ detail, completed: 0, total });
  }
}
/** 构建缓存的容量回收。
 *
 * 为什么需要它：编译器为每个输出根（`digest(dist)`）建一个内容寻址目录，换 profile、
 * 换输出根、换参数都会新增一个，单个可达几十 GB，而旧目录没有任何机制回收。实测这份
 * 缓存曾长到 73GB / 250 万文件；磁盘不会自己变宽，所以给缓存一个硬上限。
 *
 * 为什么淘汰是安全的：编译器缓存按内容寻址，任何条目删掉都只是重算一遍，不存在
 * 「删了就对不上」的中间状态。也正因为重算有代价，淘汰必须按「上次使用」而不是
 * 「上次写入」——命中缓存不会改文件的 mtime，所以调用方要在**开始使用**输出根时
 * `touchCacheUse()` 记一笔（收口时再记一笔），否则一个天天命中的热目录会被当成旧的，
 * 一次中途崩溃的构建也会让它看起来没被用过。
 *
 * 两条淘汰规则，任一成立即删：
 *   - 闲置：上次使用早于 `idleMaxDays` 天（project.yaml 的 site.cacheIdleMaxDays）。
 *     能证明没人在用就回收，不必等到磁盘逼近预算；
 *   - 超预算：剩下的仍超过 `budgetBytes` 时按 LRU 删到 90% 低水位。
 *
 * 不参与容量淘汰的条目（PROTECTED）及其理由见下表。它们的 mtime 在缓存命中时同样不
 * 刷新，用 LRU 判断冷热本就不成立，所以既不进池也不计预算，只按年龄规则处理：
 *   - `symbols/`、`projects/`：重建要重新下载并重跑 clangd，代价远超渲染；
 *   - `page-cache/`：历史独立工具的私有目录，不由站点回收；
 *   - `client-artifacts/`：每次构建重写，本来就小；
 *   - `diagnostics/`：日志不是缓存，只按年龄清（STALE_LOG_DAYS）；
 *   - `use-stamps/`：本模块记「上次使用」的标记，删了就丢热/冷判断。
 * 缓存根下的散装文件（stamp、收据、历史发布辅助文件）体积可忽略，一并跳过。
 *
 * 淘汰池只收「能证明是缓存」的东西：编译器自己的输出根，加上 CACHES 登记的少数派生根
 * 缓存。其余目录**一律不动、只上报**（unmanaged）——缓存根下确实住着人和 Agent 的临时
 * 工作目录（截图、对比结果、探针产物），它们没有「删了可以重算」的保证，删掉就是毁掉
 * 别人正在做的事。默认不动是唯一安全的默认；代价是这类目录不被预算自动兜住，所以每次
 * 扫描都把它们的体积报出来，让「有东西在长」这件事不会悄无声息。
 */

import { lstat, readdir, rm, stat, utimes } from "node:fs/promises";
import { lstatSync, readdirSync } from "node:fs";
import path from "node:path";
import { atomicWrite } from "../store.mjs";
import { activeReaderLease } from "./storage-lifecycle.mjs";
import { evictSharedRenderer } from "../../renderer/shared-renderer-eviction.mjs";
import { reclaimCatalogueSpace } from "../../article/catalog/unit-catalogue.mjs";
import { outputCacheLocks, validEvictionLease, sharedControlNamespace } from "./cache-eviction-leases.mjs";

/** 摊销：一天最多全量扫一次。 */
const GC_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** 预算是硬上限；停手线留出 10% 带宽，避免「删一个、下次又补回来」的抖动。 */
const LOW_WATERMARK_RATIO = 0.9;
/** 一次性试验目录与命令日志的年龄上限：名字说明它们不会被复用，但可能仍属于在办的事。 */
const STALE_LOG_DAYS = 30;

/** 缓存根下不参与容量淘汰的条目。 */
const PROTECTED = new Set([
  "client-artifacts",
  "detached-output-retirements",
  "diagnostics",
  "page-cache",
  "projects",
  "symbols",
  "use-stamps",
  "output-retirements",
]);

/** 缓存根的直属子目录里，除编译器输出根外还确实是「删了只是重算」的那几个。
 *  这些已登记的派生缓存参与容量预算，并按最近使用时间淘汰。
 *  新增这类目录要显式登记：漏登记最多是「占着地方被上报」，登记错了才是真删数据。 */
const CACHES = new Set(["check-markdown-source", "markdown-source", "search-index"]);

const DAY_MS = 24 * 60 * 60 * 1000;

async function sizeOf(entry) {
  // Metadata traversal needs no per-file Promise/thread-pool round trip.
  // lstat preserves the rule that no symlink target is counted or traversed.
  let total = 0;
  const pending = [entry];
  let yielded = performance.now();
  while (pending.length) {
    const file = pending.pop();
    let info;
    try {
      info = lstatSync(file);
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes(error.code)) continue;
      throw error;
    }
    checked(file);
    if (observation.getStore() && performance.now() - yielded >= 50) {
      await new Promise(setImmediate);
      yielded = performance.now();
    }
    if (!info.isDirectory()) {
      total += info.size;
      continue;
    }
    let names;
    try {
      names = readdirSync(file);
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes(error.code)) continue;
      throw error;
    }
    for (const name of names) pending.push(path.join(file, name));
  }
  return total;
}

/** 条目的「上次写入」：自身与一级子项 mtime 的最大值。
 *
 * 只读一级而不是整棵树：编译器的写入都落在条目自身或其一级子目录上，而递归全树在上
 * 百万文件时本身就是一笔可观 I/O —— 摊销 GC 不该比它要保护的东西还贵。 */
async function lastWrite(entry, info = null) {
  const own = info ?? (await lstat(entry).catch(() => null));
  if (!own) return 0;
  let newest = own.mtimeMs;
  if (!own.isDirectory()) return newest;
  for (const name of await readdir(entry).catch(() => [])) {
    const child = await lstat(path.join(entry, name)).catch(() => null);
    if (child && child.mtimeMs > newest) newest = child.mtimeMs;
  }
  return newest;
}

async function entriesOf(directory) {
  const names = await readdir(directory).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const entries = [];
  for (const name of names) {
    const entry = path.join(directory, name);
    const info = await lstat(entry).catch(() => null);
    if (info) entries.push({ name, entry, info });
    checked(entry);
  }
  return entries;
}

/** 记「上次使用」的标记路径。标记刻意放在缓存根下的独立目录，不塞进编译器自己的
 *  输出根目录里 —— 那里面的文件由编译器的收据与清理逻辑管，加一个它不认识的记号
 *  等于让两套清理规则互相猜。 */
function stampFor(cacheRoot, name) {
  return path.join(cacheRoot, "use-stamps", name);
}

/** 淘汰池：编译器按输出根分的目录，加上 CACHES 登记的根级缓存。
 *  每个条目是一个整体，按「上次使用」从旧到新排。 */
async function poolEntries(
  cacheRoot,
  protectedDirs,
  retained,
  maintenanceLease,
  compilerOnly,
  observedSizes,
) {
  const pool = [];
  const outputLocks = await outputCacheLocks(cacheRoot);
  const consider = async (entry) => {
    const marker = await stat(stampFor(cacheRoot, entry.name)).catch(() => null);
    const used = Math.max(await lastWrite(entry.entry, entry.info), marker?.mtimeMs ?? 0);
    // Capacity observations may precede the exclusive deletion phase. A new
    // directory is accounted on the next maintenance turn rather than forcing
    // another unbounded metadata walk while foreground readers are excluded.
    const bytes = observedSizes
      ? (observedSizes.get(entry.entry) ?? entry.info.size)
      : await sizeOf(entry.entry);
    pool.push({ ...entry, bytes, used });
  };
  for (const entry of await entriesOf(path.join(cacheRoot, "compiler"))) {
    if (!entry.info.isDirectory()) continue;
    if (protectedDirs.has(entry.name)) continue;
    entry.sharedControl = await sharedControlNamespace(entry.entry);
    if (entry.sharedControl === null) {
      retained.push({ name: entry.name, reason: "unmapped-output" });
      continue;
    }
    if (
      await lstat(path.join(entry.entry, "state.json.journal")).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      })
    ) {
      retained.push({ name: entry.name, reason: "pending-output-transaction" });
      continue;
    }
    const owned = await validEvictionLease(maintenanceLease, entry.name);
    if (
      (entry.name === "shared" || entry.sharedControl) &&
      (!owned || (entry.sharedControl && !(await validEvictionLease(maintenanceLease, "shared"))))
    ) {
      retained.push({ name: entry.name, reason: "exclusive-maintenance-required" });
      continue;
    }
    if (outputLocks.has(entry.name) && !owned) {
      retained.push({ name: entry.name, reason: "custom-output-lock-present" });
      continue;
    }
    // A custom-output compiler owns this lock while using the entire CAS.
    // Even an unreadable/stale lock is not evidence that removing its data is safe.
    if (
      !owned &&
      (await lstat(path.join(entry.entry, "build.lock")).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      }))
    ) {
      retained.push({ name: entry.name, reason: "build-lock-present" });
      continue;
    }
    await consider(entry);
  }
  for (const entry of compilerOnly ? [] : await entriesOf(cacheRoot)) {
    if (!entry.info.isDirectory() || !CACHES.has(entry.name)) continue;
    await consider(entry);
  }
  pool.sort((a, b) => a.used - b.used);
  return pool;
}

/** 既不是保护项、也不是一次性试验目录、也不在 CACHES 登记里的目录：不认识，就不动。
 *  上报它是为了让「有东西在缓存根里长」这件事可见 —— 不删是安全的默认，装作没看见不是。
 *
 *  注意这里全部用 lstat：缓存根下的 `node_modules` 是 `cache-layout.mjs` 放的解析用
 *  符号链接，不是缓存条目。lstat 让符号链接落在「非目录」一侧而不被当成候选，正是我们要的；
 *  换成 stat 会把它当目录算进体积，还可能被当冷条目淘汰掉，从而让渲染器 bundle 找不到
 *  react。 */
function unmanagedNames(cacheRoot, names) {
  return names.filter((name) => name !== "compiler" && !PROTECTED.has(name) && !CACHES.has(name));
}

/** 命令日志按保留期清理；实验目录由资源登记和归档入口处理。 */
async function staleEntries(cacheRoot) {
  const stale = [];
  // Experiment names do not prove ownership or reproducibility. The registered
  // output lifecycle archives ended experiments; unknown directories stay put.
  const logCutoff = Date.now() - STALE_LOG_DAYS * DAY_MS;
  for (const entry of await entriesOf(path.join(cacheRoot, "diagnostics", "commands"))) {
    if (!entry.info.isDirectory() && entry.info.mtimeMs < logCutoff)
      stale.push({ ...entry, bytes: entry.info.size, used: entry.info.mtimeMs });
  }
  return stale;
}

/** Capacity observation reads directory metadata only. It precedes renderer
 * ownership admission; deletion still uses the ordinary exclusive leases and
 * authenticated completed-product closure. Concurrent writes can change the
 * estimate, so this map never certifies resource retention or deletion. */
export function observeCacheSizes(root, options = {}) {
  if (!progressEnabled()) return observeCacheSizesImpl(root, options);
  return withTask(
    "观察缓存容量",
    (progress) =>
      observation.run({ progress, checked: 0 }, async () => {
        const sizes = await observeCacheSizesImpl(root, options);
        progress.update({ completed: observation.getStore().checked });
        return sizes;
      }),
    { kind: "phase", unit: "条目检查" },
  );
}
async function observeCacheSizesImpl(
  root,
  { buildCacheDir, force = false, auditSizes = force, compilerOnly = false, protectedDirs = [] } = {},
) {
  const cacheRoot = path.join(root, buildCacheDir),
    stamp = await stat(path.join(cacheRoot, "gc-stamp")).catch(() => null),
    sizes = new Map(),
    protectedSet = new Set(protectedDirs);
  if (stamp && !force && Date.now() - stamp.mtimeMs < GC_INTERVAL_MS) return sizes;
  const reader = await activeReaderLease(path.join(cacheRoot, "compiler", "shared"));
  if (reader)
    throw Object.assign(Error("active reader defers cache capacity observation: " + reader), {
      code: "RETIREMENT_DEFERRED",
    });
  for (const entry of await entriesOf(path.join(cacheRoot, "compiler")))
    if (entry.info.isDirectory() && !protectedSet.has(entry.name))
      sizes.set(entry.entry, await sizeOf(entry.entry));
  for (const entry of await entriesOf(cacheRoot))
    if (
      entry.info.isDirectory() &&
      ((!compilerOnly && CACHES.has(entry.name)) ||
        (auditSizes && (PROTECTED.has(entry.name) || unmanagedNames(cacheRoot, [entry.name]).length)))
    )
      sizes.set(entry.entry, await sizeOf(entry.entry));
  return sizes;
}

/**
 * 回收构建缓存。
 *
 * @param {string} root 仓库根
 * @param {object} options
 * @param {string} options.buildCacheDir 相对根的缓存目录（project.yaml 的 site.buildCacheDir）
 * @param {number} options.budgetBytes 纳入预算的字节上限；超过即淘汰到 90% 为止
 * @param {number} [options.idleMaxDays] 上次使用早于这么多天的池内条目不看预算直接淘汰；缺省不启用
 * @param {string} [options.activeDir] 当前构建自己的输出根目录名，永不淘汰
 * @param {boolean} [options.force] 忽略 24h 摊销间隔，立刻扫一遍
 * @param {boolean} [options.dryRun] 只报告不删除
 * @returns {Promise<object>} 扫描与删除的结果，交给调用方打印或断言
 */
export function pruneCache(root, options = {}) {
  if (!progressEnabled()) return pruneCacheImpl(root, options);
  return withTask(
    options.dryRun ? "缓存回收预览" : "缓存回收",
    (progress) => observation.run({ progress, checked: 0 }, () => pruneCacheImpl(root, options)),
    { kind: "phase", unit: "条目检查" },
  );
}
async function pruneCacheImpl(
  root,
  {
    buildCacheDir,
    budgetBytes,
    idleMaxDays,
    activeDir = null,
    protectedDirs = [],
    force = false,
    dryRun = false,
    auditSizes = force,
    maintenanceLease,
    compilerOnly = false,
    observedSizes,
  } = {},
) {
  if (!Number.isSafeInteger(budgetBytes) || budgetBytes <= 0)
    throw new Error("pruneCache 需要正整数预算（字节）");
  if (idleMaxDays !== undefined && (!Number.isSafeInteger(idleMaxDays) || idleMaxDays <= 0))
    throw new Error("pruneCache 的闲置天数必须是正整数");
  const retainedDirs = new Set([activeDir, ...protectedDirs].filter(Boolean));
  for (const name of retainedDirs)
    if (typeof name !== "string" || name === "." || name === ".." || path.basename(name) !== name)
      throw new Error("protected cache roots must be direct directory names");
  const cacheRoot = path.join(root, buildCacheDir);
  const stamp = path.join(cacheRoot, "gc-stamp");
  const result = {
    cacheRoot,
    budgetBytes,
    idleMaxDays: idleMaxDays ?? null,
    activeDir,
    protectedDirs: [...retainedDirs],
    retained: [],
    dryRun,
    scanned: false,
    budgetedBytes: 0,
    protectedBytes: auditSizes ? 0 : null,
    poolBytes: 0,
    removedBytes: 0,
    removed: [],
    unmanaged: [],
    unmanagedBytes: auditSizes ? 0 : null,
    budgetScope: "evictable-only/1",
    compilerOnly,
    reason: null,
  };
  const stampInfo = await stat(stamp).catch(() => null);
  if (stampInfo && !force && Date.now() - stampInfo.mtimeMs < GC_INTERVAL_MS) {
    result.reason = "interval";
    return result;
  }
  if (!(await stat(cacheRoot).catch(() => null))) {
    result.reason = "missing-cache";
    return result;
  }
  result.scanned = true;

  stage("扫描保护项与缓存目录");
  const rootEntries = await entriesOf(cacheRoot);
  for (const entry of rootEntries) {
    if (auditSizes && entry.info.isDirectory() && PROTECTED.has(entry.name))
      result.protectedBytes += observedSizes
        ? (observedSizes.get(entry.entry) ?? entry.info.size)
        : await sizeOf(entry.entry);
  }

  // 构建只报告未纳管目录名，显式维护才统计体积；它们不能改变淘汰决策。
  const unmanaged = unmanagedNames(
    cacheRoot,
    rootEntries.filter((entry) => entry.info.isDirectory()).map((entry) => entry.name),
  );
  stage("扫描未纳管目录，仅统计不删除");
  for (const name of unmanaged) {
    const bytes = auditSizes
      ? observedSizes
        ? (observedSizes.get(path.join(cacheRoot, name)) ?? 0)
        : await sizeOf(path.join(cacheRoot, name))
      : null;
    result.unmanaged.push({ name, bytes });
    if (auditSizes) result.unmanagedBytes += bytes;
  }

  // 到期的试验目录与日志先清：它们的冷由年龄证明，不靠水位，也不占预算。
  stage(dryRun ? "预览到期候选" : "处理到期候选");
  for (const entry of compilerOnly ? [] : await staleEntries(cacheRoot)) {
    if (!dryRun) await rm(entry.entry, { force: true, recursive: true });
    result.removed.push({ name: entry.name, bytes: entry.bytes, cause: "stale" });
  }

  stage("扫描可淘汰缓存与保护租约");
  const pool = await poolEntries(
    cacheRoot,
    retainedDirs,
    result.retained,
    maintenanceLease,
    compilerOnly,
    observedSizes,
  );
  result.poolBytes = pool.reduce((sum, entry) => sum + entry.bytes, 0);
  // A non-evictable index cannot be brought under the renderer-cache budget.
  // Counting it evicted every reusable renderer without reducing that index.
  result.budgetedBytes = result.poolBytes;
  const shared = pool.find((entry) => entry.name === "shared");
  let reclaimed = 0;
  if (shared) {
    stage("整理单元目录库空闲页");
    const space = await reclaimCatalogueSpace(shared.entry, {
      dryRun,
      before: force || result.poolBytes > budgetBytes ? Date.now() : Date.now() - GC_INTERVAL_MS,
      checkpoint: maintenanceLease?.checkpoint,
      validateLease: () => validEvictionLease(maintenanceLease, "shared"),
    });
    result.catalogueSpace = space;
    // Only a successful checkpoint changes the budget, never the sum of
    // logical row lengths. A preview gives an upper estimate for free pages.
    reclaimed = Math.min(shared.bytes, dryRun ? space.eligible : space.released);
    shared.bytes -= reclaimed;
  }

  stage(dryRun ? "候选判定与预览" : "执行回收", pool.length);
  const evict = async (entry, cause) => {
    maintenanceLease?.checkpoint?.();
    if (
      !dryRun &&
      /^[a-f0-9]{16}$/u.test(entry.name) &&
      maintenanceLease &&
      !(await validEvictionLease(maintenanceLease, entry.name))
    )
      throw Error("eviction lease changed before retiring namespace: " + entry.name);
    let bytes = entry.bytes;
    if (entry.name === "shared" || entry.sharedControl) {
      try {
        const retired = await evictSharedRenderer(entry.entry, {
          dryRun,
          projectRoot: root,
          allowScoped: Boolean(entry.sharedControl),
          checkpoint: maintenanceLease?.checkpoint,
          validateLease: async () =>
            (await validEvictionLease(maintenanceLease, "shared")) &&
            (await validEvictionLease(maintenanceLease, entry.name)),
        });
        bytes = retired.bytes;
        // Row deletion creates reusable pages, not free disk. If this
        // pass is still over budget, release those pages before evicting
        // another warm output. Leave them for reuse at normal pressure.
        if (!dryRun && remaining - bytes > budgetBytes && retired.changedCatalogues?.size) {
          const space = await reclaimCatalogueSpace(entry.entry, {
            dryRun: false,
            before: Infinity,
            only: retired.changedCatalogues,
            checkpoint: maintenanceLease?.checkpoint,
            validateLease: () => validEvictionLease(maintenanceLease, "shared"),
          });
          result.catalogueAfterRetirement = space;
          bytes += space.released;
        }
        result.retained.push({
          name: entry.name,
          reason: "receipt-closure",
          objects: retired.retainedObjects,
          referenceWork: retired.referenceWork,
          unitPlanObjectsRetired: retired.unitPlanObjectsRetired,
          unitPlanLogicalBytesRetired: retired.unitPlanLogicalBytesRetired,
          preparedMetadataCorruptShards: retired.preparedMetadataCorruptShards,
          bytes: entry.bytes - bytes,
        });
      } catch (error) {
        if (error.code === "RETIREMENT_DEFERRED") throw error;
        result.retained.push({ name: entry.name, reason: "closure-unproven", detail: error.message });
        return 0;
      }
    } else if (!dryRun) await rm(entry.entry, { force: true, recursive: true });
    result.removed.push({ name: entry.name, bytes, cause });
    checked(entry.name);
    return bytes;
  };

  // 闲置先清：「这么多天没人用」本身就证明可回收，与磁盘离预算还有多远无关。
  const idleCutoff = idleMaxDays === undefined ? -Infinity : Date.now() - idleMaxDays * DAY_MS;
  let remaining = result.budgetedBytes - reclaimed,
    idle = 0;
  for (const entry of pool) {
    if (entry.used >= idleCutoff) break; // 池按 used 升序，第一条不闲置的之后都不闲置
    remaining -= await evict(entry, "idle");
    idle++;
  }

  if (remaining > budgetBytes) {
    const low = Math.floor(budgetBytes * LOW_WATERMARK_RATIO);
    for (const entry of pool.slice(idle)) {
      if (remaining <= low) break;
      remaining -= await evict(entry, "over-budget");
    }
    result.reason = "over-budget";
  } else {
    result.reason = idle ? "idle" : "under-budget";
  }
  const observed = observation.getStore();
  observed?.progress.update({
    completed: pool.length,
    detail: dryRun ? "候选判定完成（未删除）" : "回收完成",
    removed: result.removed.length,
  });
  result.remainingBudgetedBytes = remaining;
  result.removedBytes = result.removed.reduce((sum, entry) => sum + entry.bytes, 0);
  if (!dryRun && !result.retained.some((entry) => entry.reason === "closure-unproven"))
    await atomicWrite(stamp, String(Date.now()));
  return result;
}

/** 记录「这个输出根刚被用过」。
 *
 * 命中缓存时 `gcCommittedOutputs` 会提前返回，目录 mtime 停在最后一次写入那天，纯命中
 * 的热目录会被 LRU 误判成旧的。构建一拿到输出根就记一笔、收口时再记一笔：前者保证中途
 * 崩溃或被打断的构建也留下热度，后者让长构建的结束时间也算数。
 */
export async function touchCacheUse(root, { buildCacheDir, activeDir }) {
  if (!activeDir) return;
  const directory = path.join(root, buildCacheDir, "compiler", activeDir);
  if (!(await stat(directory).catch(() => null))) return;
  const marker = stampFor(path.join(root, buildCacheDir), activeDir);
  const stamp = new Date();
  try {
    await utimes(marker, stamp, stamp);
  } catch {
    await atomicWrite(marker, String(Date.now()));
  }
}
