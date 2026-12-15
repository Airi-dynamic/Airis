#!/usr/bin/env node
/** 手动收口构建缓存。
 *
 * 平时的回收由构建自己摊销（每个构建收口时记一笔使用时间，一天最多全量扫一次），
 * 这条命令存在的理由是「现在就要腾空间」：磁盘告急时不该等到下一次构造成立。
 * 因此它默认 `force`，不受 24h 间隔约束。`--dry-run` 只报告，`--budget-bytes`
 * 允许临时收紧预算试试水，而不必改 project.yaml。
 */
import { pruneCache, observeCacheSizes } from "./storage/cache/cache-gc.mjs";
import path from "node:path";
import { digest } from "./storage/content-identity.mjs";
import { acquireBuildLock } from "../platform/build-lock.mjs";
import { planCacheEviction, sharedControlNamespace } from "./storage/cache/cache-eviction-leases.mjs";
import { projectConfig, projectRootPath } from "../scripts/project-config.mjs";

function fail(message) {
  console.error(`cache-gc: ${message}`);
  console.error(
    "用法：cache-gc.mjs [--dry-run] [--compiler-only] [--audit-sizes] [--budget-bytes <字节>] [--proofs=pack|legacy | --symbols] [--json]",
  );
  process.exit(2);
}

const options = {
  dryRun: false,
  force: true,
  json: false,
  auditSizes: false,
  compilerOnly: false,
  budgetBytes: projectConfig.site.cacheBudgetBytes,
};
const argv = process.argv.slice(2);
for (let index = 0; index < argv.length; index++) {
  const argument = argv[index];
  if (argument === "--dry-run") options.dryRun = true;
  else if (argument === "--symbols") options.symbols = true;
  else if (argument === "--proofs=pack" || argument === "--proofs=legacy")
    options.proofs = argument.slice("--proofs=".length);
  else if (argument === "--compiler-only") options.compilerOnly = true;
  else if (argument === "--audit-sizes") options.auditSizes = true;
  else if (argument === "--json") options.json = true;
  else if (argument === "--budget-bytes") {
    const raw = argv[++index];
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value <= 0)
      fail(`--budget-bytes 需要正整数字节，收到 ${raw ?? "(缺失)"}`);
    options.budgetBytes = value;
  } else fail(`未知参数 ${argument}`);
}
if (options.symbols) {
  if (options.proofs || options.compilerOnly || options.auditSizes || argv.includes("--budget-bytes"))
    fail("符号维护独立运行，不能同时执行其他缓存操作");
  const { collectWorkspaceSymbols } = await import("./symbols/symbols-cache-gc.mjs");
  const cache = path.join(projectRootPath, projectConfig.site.buildCacheDir);
  const report = await collectWorkspaceSymbols({
    symbols: path.join(cache, "symbols"),
    compilerRoot: path.join(cache, "compiler"),
    apply: !options.dryRun,
  });
  console.log(JSON.stringify(report, null, 2));
  if (["busy", "changed", "partial"].includes(report.status)) process.exitCode = 1;
} else if (options.proofs) {
  if (options.compilerOnly || options.auditSizes || argv.includes("--budget-bytes"))
    fail("证明库换代独立运行，不能同时驱逐渲染缓存");
  const { repackNavigationProofs } = await import("./storage/proofs/proof-repack.mjs");
  const report = await repackNavigationProofs(
    path.join(projectRootPath, projectConfig.site.buildCacheDir, "symbols"),
    {
      pack: options.proofs === "pack",
      dryRun: options.dryRun,
    },
  );
  console.log(JSON.stringify(report, null, 2));
  if (["busy", "changed"].includes(report.status)) process.exitCode = 1;
} else {
  if (options.budgetBytes === undefined)
    fail("project.yaml 里没有 site.cacheBudgetBytes，且命令行也没给 --budget-bytes");

  // Manual maintenance must not count the currently published renderer as an
  // obsolete output root, nor contend with a normal build using shared caches.
  const defaultOutput = path.resolve(projectRootPath, projectConfig.site.distRoot);
  const requestedOutput = path.resolve(process.env.AIRI_COMPILER_OUTPUT_ROOT ?? defaultOutput);
  const protectedDirs = [];
  for (const namespace of new Set(
    [defaultOutput, requestedOutput].map((output) => digest(output).slice(0, 16)),
  ))
    if (
      !(await sharedControlNamespace(
        path.join(projectRootPath, projectConfig.site.buildCacheDir, "compiler", namespace),
      ))
    )
      protectedDirs.push(namespace);
  let result, leases, release;
  try {
    const observedSizes = await observeCacheSizes(projectRootPath, {
      buildCacheDir: projectConfig.site.buildCacheDir,
      force: options.force,
      auditSizes: options.auditSizes,
      compilerOnly: options.compilerOnly,
      protectedDirs,
    });
    release = await acquireBuildLock(
      path.join(projectRootPath, projectConfig.site.buildCacheDir, "build.lock"),
    );
    leases = await planCacheEviction({
      root: projectRootPath,
      cacheRoot: path.join(projectRootPath, projectConfig.site.buildCacheDir),
      protectedDirs,
      // A truthful shared-cache preview needs the same exclusive snapshot as
      // application. The lease grants inspection; dryRun still forbids deletion.
      apply: true,
    });
    result = await pruneCache(projectRootPath, {
      buildCacheDir: projectConfig.site.buildCacheDir,
      budgetBytes: options.budgetBytes,
      idleMaxDays: projectConfig.site.cacheIdleMaxDays,
      force: options.force,
      dryRun: options.dryRun,
      auditSizes: options.auditSizes,
      compilerOnly: options.compilerOnly,
      activeDir: protectedDirs.includes(digest(requestedOutput).slice(0, 16))
        ? digest(requestedOutput).slice(0, 16)
        : null,
      protectedDirs: leases.protectedDirs,
      maintenanceLease: leases.token,
      observedSizes,
    });
    result.evictionLeaseProtections = leases.reasons;
  } catch (error) {
    if (!["RETIREMENT_DEFERRED", "BUILD_LOCK_HELD"].includes(error.code)) throw error;
    result = { reason: "deferred", code: error.code, detail: error.message, dryRun: options.dryRun };
  } finally {
    await leases?.release();
    await release?.();
  }
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.reason === "deferred") {
    console.log("前台任务正在使用缓存，本轮维护已让出，未完成的部分可在空闲后重试。");
  } else {
    const GiB = (bytes) => (bytes / 2 ** 30).toFixed(2);
    if (result.catalogueSpace?.eligible) {
      const { eligible, released } = result.catalogueSpace;
      console.log(
        options.dryRun
          ? `单元目录库可整理空闲页 ${GiB(eligible)} GiB`
          : `单元目录库主文件缩减 ${GiB(released)} GiB`,
      );
    }
    if (result.catalogueAfterRetirement?.released)
      console.log(
        `旧计划退役后额外归还 ${GiB(result.catalogueAfterRetirement.released)} GiB，已计入本次回收`,
      );
    console.log(`缓存根：${result.cacheRoot}`);
    console.log(
      `可淘汰缓存预算 ${GiB(result.budgetBytes)}GiB；池内 ${GiB(result.budgetedBytes)}GiB；保护项 ${result.protectedBytes === null ? "未扫描" : GiB(result.protectedBytes) + "GiB"}（不计入该预算）`,
    );
    if (result.reason === "interval") console.log("距上次扫描不足 24 小时且未加 --force，本次不扫。");
    else if (result.reason === "missing-cache") console.log("缓存目录不存在，无需回收。");
    else {
      console.log(
        `${options.dryRun ? "将删除" : "已删除"} ${result.removed.length} 项，共 ${GiB(result.removedBytes)}GiB（${result.reason}）`,
      );
      const causes = {
        idle: `闲置超过 ${result.idleMaxDays} 天`,
        "over-budget": "超预算",
        stale: "试验目录/日志过期",
      };
      for (const entry of result.removed)
        console.log(`  - ${entry.name} (${GiB(entry.bytes)}GiB，${causes[entry.cause] ?? entry.cause})`);
      for (const entry of result.retained) {
        if (entry.reason === "closure-unproven")
          console.log(`  ! ${entry.name} 保留：引用核验未完成（${entry.detail}）`);
        if (entry.preparedMetadataCorruptShards?.length)
          console.log(
            `  ! ${entry.name} 跳过损坏的准备元数据分片：${entry.preparedMetadataCorruptShards.join("、")}`,
          );
      }
      if (!result.removed.length && result.reason === "under-budget")
        console.log(
          `预算之内${result.idleMaxDays ? `、也没有闲置超过 ${result.idleMaxDays} 天的条目` : ""}，没有需要淘汰的。`,
        );
      if (result.unmanaged.length) {
        console.log(
          `另有 ${result.unmanaged.length} 个目录不认识（${result.unmanagedBytes === null ? "体积未扫描" : "共 " + GiB(result.unmanagedBytes) + "GiB"}），不在预算内、也不会被删：`,
        );
        for (const entry of result.unmanaged) console.log(`  ? ${entry.name} (${GiB(entry.bytes)}GiB)`);
        console.log("  它们若是缓存，登记进 cache-gc.mjs 的 CACHES 才会纳入预算；否则请自行清理。");
      }
    }
  }
}
