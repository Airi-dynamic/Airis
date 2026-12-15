import path from "node:path";
import { readFile, readdir, lstat, realpath } from "node:fs/promises";
import { digest } from "../../storage/content-identity.mjs";
import { atomicWrite } from "../../storage/store.mjs";
import { durableHistoryUnlink, durableHistoryWrite } from "../../storage/proofs/durable-history.mjs";
import { acquireBuildLock, commandOutputLockName } from "../../../platform/build-lock.mjs";
import { readOutputReceipt } from "../transaction.mjs";
import { composeOutputManifests } from "../output-manifest.mjs";
import { drainOutputRetirements, retirementQueueEmpty } from "./output-gc-queue.mjs";
import { pruneCache, observeCacheSizes } from "../../storage/cache/cache-gc.mjs";
import { planCacheEviction } from "../../storage/cache/cache-eviction-leases.mjs";
import { maintainReceiptParts } from "../receipts/receipt-part-maintenance.mjs";
import { outputReceiptControls, outputReceiptParts } from "../output-receipt.mjs";

const missing = (error) => {
  if (error.code === "ENOENT") return null;
  throw error;
};
const registryDirectory = (workspace) => path.join(workspace, ".cache/site/output-retirements");

// A copied registry never adopts the old output, even if a framework alias
// now resolves to the same physical cache. Only inspect the strings from the
// old owner. Preserve the descriptor locally; no old path is opened or locked.
function formerOwner(workspace, record) {
  if (
    typeof record?.root !== "string" ||
    record.root.startsWith(workspace + path.sep) ||
    typeof record.stateFile !== "string" ||
    record.cachePolicy?.buildCacheDir !== ".cache/site"
  )
    return null;
  const namespace = path.dirname(record.stateFile);
  const base = path.dirname(path.dirname(namespace));
  const origin = path.dirname(path.dirname(base));
  if (
    origin === workspace ||
    origin === path.parse(origin).root ||
    base !== path.join(origin, ".cache/site") ||
    namespace !== path.join(base, "compiler", digest(record.root).slice(0, 16)) ||
    ![
      path.join(base, "build.lock"),
      path.join(namespace, "build.lock"),
      path.join(base, commandOutputLockName(record.root)),
    ].includes(record.producerLock)
  )
    return null;
  validate(origin, record);
  return origin;
}
async function detach(workspace, file, bytes) {
  const target = path.join(workspace, ".cache/site/detached-output-retirements", digest(bytes) + ".json");
  await durableHistoryWrite(target, bytes);
  if ((await readFile(file, "utf8").catch(missing)) !== bytes) throw Error("output registration changed");
  await durableHistoryUnlink(file);
  return target;
}
function validate(workspace, record) {
  if (record?.version !== 1) throw Error("invalid output maintenance registration");
  for (const name of ["root", "file", "stateFile", "producerLock"])
    if (
      typeof record[name] !== "string" ||
      path.resolve(record[name]) !== record[name] ||
      !record[name].startsWith(workspace + path.sep)
    )
      throw Error("output maintenance escaped workspace");
  if (
    path.basename(record.file) !== "output-gc-queue.json" ||
    path.basename(record.stateFile) !== "state.json" ||
    path.dirname(record.file) !== path.dirname(record.stateFile) ||
    !record.file.startsWith(path.join(workspace, ".cache") + path.sep)
  )
    throw Error("invalid output maintenance receipt");
  const policy = record.cachePolicy;
  if (
    policy &&
    (typeof policy.buildCacheDir !== "string" ||
      !policy.buildCacheDir.startsWith(".cache/") ||
      policy.buildCacheDir.split("/").some((part) => !part || part === ".." || part === ".") ||
      !Number.isSafeInteger(policy.budgetBytes) ||
      policy.budgetBytes <= 0 ||
      (policy.idleMaxDays !== undefined &&
        (!Number.isSafeInteger(policy.idleMaxDays) || policy.idleMaxDays <= 0)) ||
      path.dirname(path.dirname(record.stateFile)) !== path.join(workspace, policy.buildCacheDir, "compiler"))
  )
    throw Error("invalid output cache maintenance policy");
}

/** Registration conveys the producer's exact receipt and lock, including the
 * primary dist. It grants file reconciliation, never historical tree removal. */
export async function registerOutputMaintenance(workspace, record) {
  workspace = await realpath(workspace);
  record = { version: 1, ...record };
  record.root = await realpath(record.root);
  for (const name of ["file", "stateFile", "producerLock"])
    record[name] = path.join(await realpath(path.dirname(record[name])), path.basename(record[name]));
  validate(workspace, record);
  if (JSON.parse(await readFile(record.producerLock, "utf8")).pid !== process.pid)
    throw Error("output maintenance registration requires the producer lock");
  const file = path.join(registryDirectory(workspace), digest(record.root) + ".json");
  const bytes = JSON.stringify(record);
  if ((await readFile(file, "utf8").catch(missing)) !== bytes) await atomicWrite(file, bytes);
}

export async function maintenanceHeader(file) {
  if (await lstat(file + ".journal").catch(missing))
    throw Object.assign(Error("pending output transaction retains the output tree"), {
      code: "RETIREMENT_DEFERRED",
    });
  if (!(await lstat(file)).isFile() || (await realpath(file)) !== path.resolve(file))
    throw Error("redirected output receipt");
  const bytes = await readFile(file),
    state = JSON.parse(bytes);
  if (!state?.root || (typeof state.root.outputs !== "object" && state.root.outputsParts === undefined))
    throw Error("invalid committed output receipt");
  outputReceiptParts(state); // Validate actual header descriptors without bulk IO.
  return { bytes, state };
}

// An explicit output outside the registered site cannot confer deletion
// authority on a background workspace worker. While the producer owns the
// output, consume one batch of its actual deltas and leave any full scan for
// explicit output maintenance. The internal receipt store is still ours.
export async function maintainExplicitOutput(stateFile, options) {
  const header = await maintenanceHeader(stateFile);
  const controls = await outputReceiptControls(options.root, { generation: header.state.generation });
  const batch = { budgetMs: 0, minimumBatches: 1 };
  const result = await drainOutputRetirements({
    ...options,
    ...batch,
    current: composeOutputManifests(options.current, controls),
    queuedOnly: true,
  });
  await maintainReceiptParts(stateFile, { ...batch, header });
  return { ...result, eligible: 0 };
}
async function queuesEmpty(record, generation) {
  return (
    (await retirementQueueEmpty({ root: record.root, file: record.file, generation })) &&
    (await retirementQueueEmpty({
      root: record.stateFile + ".parts",
      file: record.stateFile + ".parts-gc.json",
      generation,
    }))
  );
}

export async function maintainOutputRetirements(workspace, { budgetMs = 2000, workspaceCacheDir } = {}) {
  workspace = await realpath(workspace);
  const directory = registryDirectory(workspace),
    completed = [],
    deferred = [],
    policies = new Map(),
    caches = [];
  for (const name of await readdir(directory).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  })) {
    let release;
    try {
      if (!/^[a-f0-9]{64}\.json$/u.test(name)) throw Error("invalid output maintenance registry");
      const file = path.join(directory, name);
      if (!(await lstat(file)).isFile() || (await realpath(file)) !== file)
        throw Error("redirected output maintenance registry");
      const bytes = await readFile(file, "utf8");
      const record = JSON.parse(bytes);
      if (name !== digest(record.root) + ".json") throw Error("output maintenance identity mismatch");
      const origin = formerOwner(workspace, record);
      if (origin) {
        completed.push({
          root: record.root,
          skipped: "foreign-workspace",
          origin,
          registration: await detach(workspace, file, bytes),
        });
        continue;
      }
      validate(workspace, record);
      if (record.cachePolicy && record.cachePolicy.buildCacheDir !== workspaceCacheDir) {
        const key = record.cachePolicy.buildCacheDir;
        const policy = policies.get(key) ?? { ...record.cachePolicy, protectedDirs: [] };
        policy.protectedDirs.push(path.basename(path.dirname(record.stateFile)));
        policies.set(key, policy);
      }
      // This optional preflight grants no deletion authority. If a producer
      // changes afterward its normal enqueue/request nonce schedules another
      // pass. Unknown/corrupt data still reaches the ordinary locked checks.
      let empty = false;
      try {
        const header = await maintenanceHeader(record.stateFile);
        empty = await queuesEmpty(record, header.state.generation);
      } catch {
        /* Locked path retains the original validation/diagnostic. */
      }
      if (empty) {
        completed.push({
          root: record.root,
          files: 0,
          bytes: 0,
          pending: 0,
          eligible: 0,
          needsScan: false,
          skipped: "empty-queues",
        });
        continue;
      }
      release = await acquireBuildLock(record.producerLock);
      // A retired output can outlive its registry entry, and so can an output
      // whose compiler namespace was retired. Without a receipt or journal
      // there is nothing to reconcile files against; the next build of that
      // output registers again. While holding the producer lock, remove the
      // registration only if the registry is still ours.
      if (
        !(await lstat(record.stateFile).catch(missing)) &&
        !(await lstat(record.stateFile + ".journal").catch(missing)) &&
        bytes === (await readFile(file, "utf8").catch(missing))
      ) {
        completed.push({
          root: record.root,
          skipped: "retired-output",
          registration: await detach(workspace, file, bytes),
        });
        continue;
      }
      const deadline = performance.now() + budgetMs,
        remaining = () => Math.max(0, deadline - performance.now());
      const header = await maintenanceHeader(record.stateFile),
        generation = header.state.generation;
      let result = { files: 0, bytes: 0, pending: 0, eligible: 0, needsScan: false, skipped: "empty-queue" };
      if (!(await retirementQueueEmpty({ root: record.root, file: record.file, generation }))) {
        // The complete latest ownership remains the authority for every
        // selected batch; SQLite stores only retirement intent, never claims.
        const state = await readOutputReceipt(record.stateFile);
        if (!state || state.generation !== generation) throw Error("output maintenance receipt changed");
        const current = composeOutputManifests(
          state.root?.outputs ?? {},
          ...Object.values(state.collections ?? {}).map((c) => c.outputs),
          await outputReceiptControls(record.root, { generation }),
        );
        result = await drainOutputRetirements({
          ...record,
          generation,
          current,
          budgetMs: remaining(),
          minimumBatches: 1,
        });
      }
      const receiptParts = (await retirementQueueEmpty({
        root: record.stateFile + ".parts",
        file: record.stateFile + ".parts-gc.json",
        generation,
      }))
        ? { files: 0, bytes: 0, pending: 0, eligible: 0, needsScan: false, skipped: "empty-queue" }
        : await maintainReceiptParts(record.stateFile, { budgetMs: remaining(), header, minimumBatches: 1 });
      completed.push({ root: record.root, ...result, receiptParts });
      if (receiptParts.pending)
        deferred.push({
          path: record.stateFile,
          code: "RETIREMENT_DEFERRED",
          reason: `${receiptParts.pending} receipt parts pending`,
        });
      if (result.pending)
        deferred.push({
          path: record.root,
          code: "RETIREMENT_DEFERRED",
          reason: `${result.pending} output retirements pending`,
        });
    } catch (error) {
      deferred.push({
        path: path.join(directory, name),
        code: error.code ?? "OUTPUT_RETIREMENT_FAILED",
        reason: error.message,
      });
    } finally {
      await release?.();
    }
  }
  for (const policy of policies.values()) {
    let eviction;
    try {
      const observedSizes = await observeCacheSizes(workspace, policy);
      eviction = await planCacheEviction({
        root: workspace,
        cacheRoot: path.join(workspace, policy.buildCacheDir),
        protectedDirs: policy.protectedDirs,
        apply: true,
      });
      caches.push(
        await pruneCache(workspace, {
          ...policy,
          protectedDirs: eviction.protectedDirs,
          maintenanceLease: eviction.token,
          observedSizes,
        }),
      );
    } catch (error) {
      deferred.push({
        path: policy.buildCacheDir,
        code: error.code ?? "CACHE_RETIREMENT_FAILED",
        reason: error.message,
      });
    } finally {
      await eviction?.release();
    }
  }
  return { completed, deferred, caches };
}
