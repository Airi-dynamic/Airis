import { readFile, lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { atomicWrite } from "../../storage/store.mjs";
import { outputPath } from "../output-path.mjs";
import {
  isOutputControl,
  removeRetiredOutputs,
  createRetiredOutputRemover,
  unreferencedOutputNames,
} from "./output-gc.mjs";
import { openRetirementQueue, migrateRetirementQueue } from "./output-gc-queue-store.mjs";

// Bound the legacy inline representation. Only crossing this limit performs a
// one-time whole-backlog migration; later producers append their actual delta.
const INLINE_LIMIT = 1024;
/** Frozen commands reach the producer's cache through a controlled directory
 * alias. Bind both callers to that physical parent, while keeping the queue,
 * database and output-root leaf checks independent of directory aliases. */
async function queueLocation(root, file) {
  const [outputParent, queueParent] = await Promise.all([
    realpath(path.dirname(root)),
    realpath(path.dirname(file)),
  ]);
  return {
    root: path.join(outputParent, path.basename(root)),
    file: path.join(queueParent, path.basename(file)),
  };
}
async function readQueue(file) {
  const info = await lstat(file).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info) return null;
  if (!info.isFile() || (await realpath(file)) !== path.resolve(file))
    throw Error("redirected output retirement queue");
  const state = JSON.parse(await readFile(file, "utf8"));
  if (state?.version === 2 && (!Array.isArray(state.pending) || typeof state.needsScan !== "boolean"))
    throw Error("invalid output retirement queue");
  return state;
}
const checked = (root, names, hasCurrent) =>
  [...new Set(names)].filter((name) => {
    outputPath(root, name);
    return !isOutputControl(name) && !hasCurrent(name);
  });
const statistics = (state, extra = {}) => ({
  files: 0,
  bytes: 0,
  pending: state.pending,
  eligible: state.pending,
  needsScan: state.needsScan,
  ...extra,
});
function inlineState(
  old,
  {
    generation,
    previousGeneration,
    root,
    current,
    retired,
    hasCurrent = (name) => Object.hasOwn(current, name),
  },
) {
  const known = old?.version === 2;
  // Validate all old names once before migration or bounded legacy work. A bad
  // queue never becomes an authenticated database or a no-work observation.
  if (known) for (const name of old.pending) outputPath(root, name);
  return {
    version: 2,
    generation,
    pending: [...new Set([...(known ? old.pending : []), ...checked(root, retired, hasCurrent)])],
    needsScan:
      !known || old.needsScan || (old.generation !== generation && old.generation !== previousGeneration),
  };
}

/** Optional maintenance preflight only. It authorizes neither deletion nor
 * build reuse. A concurrent producer can only make this skip defer its GC. */
export async function retirementQueueEmpty({ root, file, generation }) {
  ({ root, file } = await queueLocation(root, file));
  const old = await readQueue(file);
  if (!old) return false;
  if (old.version === 2) return old.generation === generation && !old.needsScan && old.pending.length === 0;
  if (old.version !== 3) return false;
  const queue = await openRetirementQueue(file, old, root);
  try {
    return queue.state.generation === generation && !queue.state.needsScan && queue.state.pending === 0;
  } finally {
    queue.close();
  }
}

/** Producer holds its normal output lock. Persist only the supplied retirement
 * delta; do not enumerate, copy or unlink any output before responding. */
export async function enqueueOutputRetirements(options) {
  options = { ...options, ...(await queueLocation(options.root, options.file)) };
  const {
    root,
    file,
    generation,
    previousGeneration,
    current,
    retired = [],
    hasCurrent = (name) => Object.hasOwn(current, name),
  } = options;
  let old = await readQueue(file);
  if (old?.version !== 3) {
    const state = inlineState(old, { ...options, retired });
    if (state.pending.length <= INLINE_LIMIT) {
      if (JSON.stringify(state) !== JSON.stringify(old)) await atomicWrite(file, JSON.stringify(state));
      return statistics({ ...state, pending: state.pending.length });
    }
    old = await migrateRetirementQueue(file, root, state);
  }
  const queue = await openRetirementQueue(file, old, root, { writable: true });
  try {
    await queue.append(checked(root, retired, hasCurrent), { generation, previousGeneration });
    return statistics(queue.state, { eligibleIsUpperBound: true });
  } finally {
    queue.close();
  }
}

/** Maintenance holds the producer lock and the latest receipt. Intent remains
 * queued until its physical deletion succeeds; a crash repeats that batch and
 * rechecks resurrected names against the next pass's latest ownership. */
export async function drainOutputRetirements({
  root,
  file,
  generation,
  current,
  previousGeneration,
  retired = [],
  budgetMs = 2000,
  full = false,
  dryRun = false,
  remove = removeRetiredOutputs,
  scan = unreferencedOutputNames,
  minimumBatches = 0,
  queuedOnly = false,
}) {
  ({ root, file } = await queueLocation(root, file));
  let remover;
  const removeBatch = async (...args) => {
    remover ??= remove === removeRetiredOutputs ? createRetiredOutputRemover(root) : Promise.resolve(remove);
    return (await remover)(...args);
  };
  const started = performance.now(),
    hasCurrent = (name) => Object.hasOwn(current, name);
  let old = await readQueue(file),
    initialScanned = false;
  if (old?.version !== 3) {
    const state = inlineState(old, { generation, previousGeneration, root, current, retired });
    const scanRequired = !queuedOnly && (full || state.needsScan);
    if (scanRequired) {
      state.pending = checked(root, [...state.pending, ...(await scan(root, current))], hasCurrent);
      state.needsScan = false;
    }
    if (state.pending.length > INLINE_LIMIT && !dryRun) {
      old = await migrateRetirementQueue(file, root, state);
      initialScanned = scanRequired;
    } else {
      // Small queues retain the existing JSON wire format and dry-run behavior.
      state.pending = checked(root, state.pending, hasCurrent);
      if (!dryRun && JSON.stringify(state) !== JSON.stringify(old))
        await atomicWrite(file, JSON.stringify(state));
      let cursor = 0,
        files = 0,
        bytes = 0,
        batches = 0;
      while (
        cursor < state.pending.length &&
        (full || (!dryRun && batches < minimumBatches) || performance.now() - started < budgetMs)
      ) {
        const batch = state.pending.slice(cursor, cursor + 256);
        const result = await removeBatch(
          root,
          Object.fromEntries(batch.map((name) => [name, true])),
          current,
          { candidates: batch, dryRun },
        );
        files += result.files;
        bytes += result.bytes;
        cursor += batch.length;
        batches++;
      }
      if (!dryRun && cursor) {
        state.pending = state.pending.slice(cursor);
        await atomicWrite(file, JSON.stringify(state));
      }
      return statistics(
        { ...state, pending: state.pending.length },
        {
          files,
          bytes,
          eligible: state.pending.length - (dryRun ? cursor : 0),
          scanned: Number(scanRequired),
          elapsedMs: performance.now() - started,
          dryRun,
        },
      );
    }
  }
  const queue = await openRetirementQueue(file, old, root, { writable: !dryRun });
  try {
    const scanRequired =
      !queuedOnly &&
      (full ||
        queue.state.needsScan ||
        (queue.state.generation !== generation && queue.state.generation !== previousGeneration));
    if (dryRun) {
      // Explicit dry-run may inspect the complete backlog but publishes no
      // intent, format migration or acknowledgement.
      const names = checked(
        root,
        [...queue.all(), ...retired, ...(scanRequired ? await scan(root, current) : [])],
        hasCurrent,
      );
      let cursor = 0,
        files = 0,
        bytes = 0;
      while (cursor < names.length && (full || performance.now() - started < budgetMs)) {
        const batch = names.slice(cursor, cursor + 256);
        const result = await removeBatch(
          root,
          Object.fromEntries(batch.map((name) => [name, true])),
          current,
          { candidates: batch, dryRun: true },
        );
        files += result.files;
        bytes += result.bytes;
        cursor += batch.length;
      }
      return statistics(
        { ...queue.state, pending: names.length },
        {
          files,
          bytes,
          eligible: names.length - cursor,
          scanned: Number(scanRequired),
          elapsedMs: performance.now() - started,
          dryRun,
        },
      );
    }
    const added = scanRequired ? [...retired, ...(await scan(root, current))] : retired;
    await queue.append(checked(root, added, hasCurrent), {
      generation,
      previousGeneration,
      scanned: scanRequired,
    });
    let files = 0,
      bytes = 0,
      batches = 0;
    while (
      queue.state.pending &&
      (full || batches < minimumBatches || performance.now() - started < budgetMs)
    ) {
      const batch = queue.batch();
      if (!batch.length) throw Error("retirement queue lost pending rows");
      const candidates = checked(root, batch, hasCurrent);
      if (candidates.length) {
        const result = await removeBatch(
          root,
          Object.fromEntries(candidates.map((name) => [name, true])),
          current,
          { candidates, dryRun: false },
        );
        files += result.files;
        bytes += result.bytes;
      }
      await queue.acknowledge(batch);
      batches++;
    }
    return statistics(queue.state, {
      files,
      bytes,
      eligibleIsUpperBound: true,
      scanned: Number(scanRequired || initialScanned),
      elapsedMs: performance.now() - started,
      dryRun,
    });
  } finally {
    queue.close();
  }
}
