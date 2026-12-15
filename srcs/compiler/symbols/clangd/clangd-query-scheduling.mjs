/** Keep process budgets separate from the per-file AST and hierarchy lifetime. */
import { cpuWorkers } from "../../../scripts/config/hardware.mjs";
import { CLANGD_FILE_SESSION_POLICY } from "./symbols-clangd-file-session.mjs";

// The hardware lease supplies defaults. An explicit lane count can exceed a
// default cap when the caller has budgeted a different compiler workload.
const compilerBytes = 2 * 1024 ** 3;
const queryBytes = 512 * 1024 ** 2;
function lanes(config, key, perWorkerBytes, cap = Infinity) {
  const value = config[key];
  if (value === undefined) return Math.min(cap, cpuWorkers({ perWorkerBytes }));
  if (!Number.isSafeInteger(value) || value <= 0) throw Error(`clangd ${key} must be a positive integer`);
  return value;
}

export const clangdIndexJobs = (config) => lanes(config, "indexJobs", compilerBytes);
export const clangdQueryLanes = (config) => lanes(config, "queryLanes", queryBytes, 32);
export const clangdServerLanes = (config) => lanes(config, "serverLanes", compilerBytes, 12);

// Shared servers process several files per process. An isolated file owns a
// synchronous foreground session and can use the entire available CPU lease.
export const clangdFileLanes = (config, isolated) =>
  lanes(config, "fileLanes", compilerBytes, isolated ? Infinity : 12);

const CLANGD_SYNC_PREAMBLE_POLICY = "synchronous-preamble/1";
const CLANGD_NATIVE_SYNC_POLICY = "synchronous-native-index/1";
/** Protocol quiet is not an AST/preamble/stdlib publication barrier. clangd
 * 17's upstream --sync runs those tasks in order, without disabling the real
 * background index. Explicit policy gets its own raw checkpoint namespace. */
export function clangdQueryBarrier(config = {}) {
  const isolated = config.querySessionPolicy === CLANGD_FILE_SESSION_POLICY;
  if (
    config.queryBarrierPolicy !== undefined &&
    ![CLANGD_SYNC_PREAMBLE_POLICY, CLANGD_NATIVE_SYNC_POLICY].includes(config.queryBarrierPolicy)
  )
    throw Error("unknown clangd query barrier policy");
  if (config.queryBarrierPolicy && !isolated)
    throw Error("synchronous preamble requires isolated main-file sessions");
  const nativeIndex = config.queryBarrierPolicy === CLANGD_NATIVE_SYNC_POLICY;
  const synchronous = nativeIndex || config.queryBarrierPolicy === CLANGD_SYNC_PREAMBLE_POLICY;
  return {
    synchronous,
    nativeIndex,
    arguments: synchronous ? ["--sync"] : [],
    namespace: nativeIndex
      ? "scoped-clangd-raw/5-isolated-native-index"
      : synchronous
        ? "scoped-clangd-raw/4-isolated-sync-preamble"
        : isolated
          ? "scoped-clangd-raw/3-isolated-main-file"
          : "scoped-clangd-raw/2",
  };
}
export function clangdFileQueryConcurrency({ queryLanes, queryClients, clients, synchronous = false }) {
  if (
    ![queryLanes, queryClients].every((x) => Number.isSafeInteger(x) && x > 0) ||
    !Number.isSafeInteger(clients) ||
    clients < 0
  )
    throw Error("invalid clangd query client admission");
  return synchronous
    ? 1
    : Math.min(queryLanes, Math.max(1, Math.ceil((queryLanes * queryClients) / Math.max(1, clients))));
}

/** A shared FIFO admission pool. Unlike a fixed `global/files` split, idle
 * capacity is immediately available to a remaining large file while the
 * aggregate request count stays bounded. */
export function createSharedLimiter(limit) {
  if (!Number.isSafeInteger(limit) || limit <= 0)
    throw Error("shared query limit must be a positive integer");
  let active = 0;
  const waiting = [];
  return async (work) => {
    if (active >= limit) await new Promise((resolve) => waiting.push(resolve));
    active++;
    try {
      return await work();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

/** Assign every live query server to exactly one current file. When the scope
 * tail contains fewer files than servers, a large file can use several clangd
 * processes instead of being capped by one server's `-j` value. */
export function partitionQueryClients(clients, taskCount) {
  if (!Number.isSafeInteger(taskCount) || taskCount <= 0 || taskCount > clients.length)
    throw Error("query task count must fit the available clients");
  return Array.from({ length: taskCount }, (_, task) =>
    clients.filter((_, index) => index % taskCount === task),
  );
}

/** Deterministic least-busy scheduling within a file's client group. Workers
 * claim another candidate as soon as they finish, so one expensive references
 * query cannot leave the other clangd processes idle behind a round-robin
 * batch barrier. */
export function createLeastBusyClientPool(clients) {
  if (!clients.length) throw Error("query client pool cannot be empty");
  const active = clients.map(() => 0);
  return async (work) => {
    let selected = 0;
    for (let index = 1; index < clients.length; index++)
      if (active[index] < active[selected]) selected = index;
    active[selected]++;
    try {
      return await work(clients[selected]);
    } finally {
      active[selected]--;
    }
  };
}
