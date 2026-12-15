/** Periodic cache work also runs without a subsequent build or output retirement. */
import path from "node:path";
import { readFile, lstat, realpath, readdir, unlink, rmdir, statfs } from "node:fs/promises";
import { loadCacheSettings, registeredFramework } from "../../scripts/config-runtime.mjs";
import { acquireBuildLock } from "../../platform/build-lock.mjs";
import { taskLog } from "../../platform/task-progress.mjs";
import { atomicWrite } from "../storage/store.mjs";
import { digest } from "../storage/content-identity.mjs";
import {
  planCacheEviction,
  sharedControlNamespace,
  validEvictionLease,
} from "../storage/cache/cache-eviction-leases.mjs";
import { pruneCache, observeCacheSizes } from "../storage/cache/cache-gc.mjs";
import { maintainSemanticInputSnapshots } from "../symbols/semantic-input-retention.mjs";
import { compactGoDownloads } from "../symbols/go/go-download-retention.mjs";

const missing = (error) => {
  if (error.code === "ENOENT") return null;
  throw error;
};
const GiB = 2 ** 30,
  DAY = 24 * 60 * 60 * 1000;

// These producers create private SQLite spools and normally remove them in
// finally. No build receipt or derived artifact names their working databases.
const rendererSpools = {
  "composition-page": "page.sqlite",
  "distinct-keys": "keys.sqlite",
  "logical-address-composition": "addresses.sqlite",
  "logical-addresses": "addresses.sqlite",
  "logical-outline": "outline.sqlite",
  "logical-outputs": "outputs.sqlite",
  "logical-range-positions": "positions.sqlite",
  "logical-source-composition": "sources.sqlite",
  "logical-source-contributions": "source.sqlite",
  "logical-unit-search": "placement.sqlite",
  "native-source-placement": "source.sqlite",
  "payload-placement": "placement.sqlite",
  "payload-state": "state.sqlite",
};

async function retireRendererSpools(root, cacheRoot) {
  const shared = path.join(cacheRoot, "compiler/shared");
  if (!(await lstat(shared).catch(missing))) return { removed: 0, bytes: 0 };
  if ((await realpath(shared)) !== shared) throw Error("redirected renderer scratch directory");
  const cutoff = Date.now() - DAY;
  const candidates = [];
  for (const entry of await readdir(shared, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/-[A-Za-z0-9]{6}$/u.test(entry.name)) continue;
    const expected = rendererSpools[entry.name.slice(0, -7)];
    if (typeof expected !== "string") continue;
    const directory = path.join(shared, entry.name);
    if ((await lstat(directory).catch(missing))?.mtimeMs < cutoff) candidates.push({ directory, expected });
  }
  if (!candidates.length) return { removed: 0, bytes: 0 };
  const lease = await planCacheEviction({ root, cacheRoot, apply: true, sharedOnly: true });
  try {
    if (!(await validEvictionLease(lease.token, "shared")))
      throw Object.assign(Error("active renderer defers scratch cleanup"), { code: "RETIREMENT_DEFERRED" });
    let removed = 0,
      bytes = 0;
    for (const { directory, expected } of candidates) {
      lease.token.checkpoint?.();
      const info = await lstat(directory).catch(missing);
      if (!info?.isDirectory() || info.mtimeMs >= cutoff) continue;
      const children = await readdir(directory, { withFileTypes: true });
      if (children.some((child) => !child.isFile() || child.name !== expected)) continue;
      if (children.length) {
        const file = path.join(directory, expected);
        const database = await lstat(file);
        if (!database.isFile() || database.mtimeMs >= cutoff) continue;
        await unlink(file);
        bytes += database.size;
      }
      await rmdir(directory);
      removed++;
    }
    return { removed, bytes };
  } finally {
    await lease.release();
  }
}

// A framework can retain the old .cache/site path as a compatibility link.
// Its registered projection owns the real cache and its own input pins. Never
// run maintenance with framework-relative pins against the linked directory.
export async function registeredCacheOwner(root, cache) {
  if (cache !== path.join(root, ".cache/site") || !(await lstat(cache).catch(missing))?.isSymbolicLink())
    return null;
  const target = await realpath(cache);
  const owner = path.dirname(path.dirname(target));
  if (
    path.dirname(owner) !== path.join(root, ".cache/registered-sites") ||
    target !== path.join(owner, ".cache/site")
  )
    return null;
  const marker = path.join(owner, ".registered-site.json");
  if (!(await lstat(marker).catch(missing))?.isFile() || (await realpath(marker)) !== marker) return null;
  const registration = registeredFramework(owner);
  return registration?.framework === root &&
    typeof registration.site === "string" &&
    digest(registration.site).slice(0, 24) === path.basename(owner) &&
    loadCacheSettings(owner).buildCacheDir === ".cache/site"
    ? owner
    : null;
}

export async function maintainWorkspaceCaches(root, { force = false } = {}) {
  root = await realpath(root);
  const site = loadCacheSettings(root),
    cache = path.resolve(root, site.buildCacheDir);
  if (!cache.startsWith(path.join(root, ".cache") + path.sep)) throw Error("unsafe maintenance cache root");
  if (!(await lstat(cache).catch(missing))) return { status: "absent" };
  if ((await realpath(cache)) !== cache) {
    const owner = await registeredCacheOwner(root, cache);
    if (owner) return { status: "registered-cache", owner };
    throw Error("redirected maintenance cache root");
  }
  const receipt = path.join(cache, "workspace-maintenance.json");
  const previous = await readFile(receipt, "utf8").then(JSON.parse).catch(missing);
  const before = await statfs(cache),
    available = Number(before.bavail) * Number(before.bsize);
  const pressure = available < 100 * GiB;
  if (!force && previous?.status === "complete" && Date.now() - previous.at < (pressure ? DAY / 24 : DAY))
    return { status: "interval", previousAt: previous.at };
  let release, leases;
  const interval = pressure ? DAY / 24 : DAY;
  const result = {
    status: "complete",
    at: Date.now(),
    availableBefore: available,
    deferred: [],
    rendererCompletedAt: previous?.rendererCompletedAt ?? 0,
    semanticInputsCompletedAt: previous?.semanticInputsCompletedAt ?? 0,
    goDownloadsCompletedAt: previous?.goDownloadsCompletedAt ?? 0,
  };
  const rendererDue = force || Date.now() - result.rendererCompletedAt >= interval;
  let spoolsComplete = true;
  if (rendererDue) {
    try {
      result.rendererSpools = await retireRendererSpools(root, cache);
      if (result.rendererSpools.removed)
        taskLog(
          `已回收 ${result.rendererSpools.removed} 个中断遗留的渲染临时目录（${result.rendererSpools.bytes} 字节）`,
        );
    } catch (error) {
      spoolsComplete = false;
      result.deferred.push({ phase: "renderer-spools", code: error.code, reason: error.message });
    }
  }
  // Independent inputs and downloads can finish before the renderer inventory.
  for (const [phase, operation] of [
    ["semanticInputs", () => maintainSemanticInputSnapshots(root, site.buildCacheDir, { apply: true })],
    ["goDownloads", () => compactGoDownloads(path.join(cache, "symbols"))],
  ]) {
    try {
      if (!force && Date.now() - result[phase + "CompletedAt"] < interval) {
        result[phase] = { status: "interval" };
        continue;
      }
      result[phase] = await operation();
      if (result[phase].status === "partial" || result[phase].disposal?.deferred?.length)
        result.deferred.push({ phase, reason: "maintenance remains pending" });
      else result[phase + "CompletedAt"] = Date.now();
    } catch (error) {
      result.deferred.push({ phase, code: error.code, reason: error.message });
    }
  }
  try {
    if (!rendererDue) {
      result.renderer = { reason: "interval" };
    } else {
      const observedSizes = await observeCacheSizes(root, {
        buildCacheDir: site.buildCacheDir,
        force: force || pressure,
        auditSizes: false,
      });
      release = await acquireBuildLock(path.join(cache, "build.lock"));
      const compiler = path.join(cache, "compiler");
      const beforeRenderer = result.deferred.length;
      if (await lstat(compiler).catch(missing)) {
        const primary = digest(path.resolve(root, site.distRoot)).slice(0, 16);
        const protectedDirs = (await sharedControlNamespace(path.join(compiler, primary))) ? [] : [primary];
        leases = await planCacheEviction({ root, cacheRoot: cache, protectedDirs, apply: true });
        result.renderer = await pruneCache(root, {
          buildCacheDir: site.buildCacheDir,
          budgetBytes: pressure ? Math.min(site.cacheBudgetBytes, 32 * GiB) : site.cacheBudgetBytes,
          idleMaxDays: site.cacheIdleMaxDays,
          force: force || pressure,
          auditSizes: false,
          protectedDirs: leases.protectedDirs,
          maintenanceLease: leases.token,
          observedSizes,
        });
        result.renderer.evictionLeaseProtections = leases.reasons;
        for (const reason of leases.reasons)
          if (reason.reason === "lease-unavailable") result.deferred.push(reason);
        for (const reason of result.renderer.retained)
          if (reason.reason === "closure-unproven") result.deferred.push(reason);
      }
      if (spoolsComplete && beforeRenderer === result.deferred.length)
        result.rendererCompletedAt = Date.now();
    }
  } catch (error) {
    result.deferred.push({ phase: "renderer", code: error.code, reason: error.message });
  } finally {
    await leases?.release();
    await release?.();
  }
  if (result.deferred.length) result.status = "deferred";
  const after = await statfs(cache);
  result.availableAfter = Number(after.bavail) * Number(after.bsize);
  result.availableChange = result.availableAfter - result.availableBefore;
  await atomicWrite(receipt, JSON.stringify(result));
  return result;
}
