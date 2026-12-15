/** One artifact slot owns idle residency R and an active total A. A historical
 * task peak P is neither an idle measurement nor a V8 heap reservation. */
import { getHeapStatistics } from "node:v8";
const workerSamples = new WeakMap();
const bytes = (value) => Number.isSafeInteger(value) && value >= 0;
export function isolateResidentBytes(statistics) {
  const fields = ["total_physical_size", "external_memory", "malloced_memory"];
  if (!fields.every((name) => bytes(statistics?.[name]))) return null;
  // physical includes the JS heap/code. external already contains ArrayBuffers
  // and external strings; heap-used/total/arrayBuffers must not be added again.
  // Current V8 malloc is kept conservatively even if some embedder accounting
  // overlaps it. Neither maximum heap capacity nor peak_malloced is resident.
  const total = fields.reduce((sum, name) => sum + statistics[name], 0);
  return bytes(total) ? total : null;
}
export const artifactResidentBytes = (slot) =>
  bytes(slot?.residentBytes)
    ? slot.residentBytes
    : Math.max(0, slot?.activeBytes ?? slot?.peakBytes ?? slot?.capacity ?? 0);
export function artifactActivationBytes(slot, task) {
  const peak = Math.max(1, task.memoryBytes ?? 1),
    resident = artifactResidentBytes(slot);
  // The document producer retains one accepted page/input domain. Its own cold
  // peak already includes that domain's baseline; unrelated warm inputs remain
  // additional live state until their owner actually releases them.
  const own =
    task.preferredInput &&
    slot?.retainedInputs?.has(task.preferredInput) &&
    (!slot.lastInput || slot.lastInput === task.preferredInput);
  return own ? Math.max(peak, resident) : peak + resident;
}
export const artifactReservedBytes = (slot) =>
  slot.busy || slot.retiring
    ? Math.max(artifactResidentBytes(slot), slot.activeBytes ?? 0)
    : artifactResidentBytes(slot);
export function artifactHostBytes(
  slots,
  { rss = process.memoryUsage().rss, heap = getHeapStatistics() } = {},
) {
  const resident = [...slots].reduce((sum, slot) => sum + artifactResidentBytes(slot), 0);
  // RSS is a single process-wide floor. Worker threads share it; giving RSS to
  // each isolate would bill the same code/allocator/other slots repeatedly.
  return Math.max(isolateResidentBytes(heap) ?? 0, rss - resident, 0);
}
export function artifactMinimumBytes(slots, tasks, { baseBytes = 0 } = {}) {
  slots = [...slots].filter((slot) => !slot.dead && !slot.retiring);
  const resident = slots.reduce((sum, slot) => sum + artifactResidentBytes(slot), 0);
  let additional = 0;
  for (const task of tasks) {
    const preferred =
        task.preferredInput && slots.find((slot) => slot.retainedInputs?.has(task.preferredInput)),
      choices = preferred ? [preferred] : [undefined, ...slots];
    additional = Math.max(
      additional,
      Math.min(
        ...choices.map((slot) =>
          Math.max(0, artifactActivationBytes(slot, task) - artifactResidentBytes(slot)),
        ),
      ),
    );
  }
  return Math.max(baseBytes, artifactHostBytes(slots)) + resident + additional;
}
export function orderedArtifactSlots(slots, preferredInputs = new Set()) {
  return [...slots].sort((a, b) => {
    const preferred = (slot) => [...(slot.retainedInputs ?? [])].some((input) => preferredInputs.has(input));
    return (
      Number(preferred(b)) - Number(preferred(a)) ||
      (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) ||
      (b.savedWorkMs ?? 0) / Math.max(1, artifactResidentBytes(b)) -
        (a.savedWorkMs ?? 0) / Math.max(1, artifactResidentBytes(a))
    );
  });
}
// Only the confirmed worker result channel supplies these statistics. The
// current ticket/worker must still own the same pending task and its P. This
// is not an admission quote or a task-input supplied residency observation.
export function recordArtifactWorkerResultSample(slot, worker, ticket, statistics) {
  const pending = slot?.pending;
  if (
    slot?.worker !== worker ||
    !pending?.received ||
    pending.ticket !== ticket ||
    slot.dead ||
    slot.closing ||
    slot.exited ||
    slot.removed
  )
    return false;
  const resident = isolateResidentBytes(statistics);
  if (resident === null) return false;
  slot.residentBytes = resident;
  slot.memorySample = { ...statistics, at: Date.now(), residentBytes: resident };
  workerSamples.set(slot, { worker, sample: slot.memorySample, residentBytes: resident });
  return true;
}
export async function sampleArtifactWorker(slot) {
  try {
    const worker = slot.worker,
      statistics = await worker.getHeapStatistics(),
      resident = isolateResidentBytes(statistics);
    if (slot.worker !== worker) return false;
    if (resident === null) return false;
    slot.residentBytes = resident;
    slot.memorySample = { ...statistics, at: Date.now(), residentBytes: resident };
    workerSamples.set(slot, { worker, sample: slot.memorySample, residentBytes: resident });
    return true;
  } catch {
    // Exit/error handling owns a dead worker. An unsupported/unavailable sample
    // keeps its old conservative active/peak charge, never a fictitious zero.
    return false;
  }
}
// Only an actual sample from the existing ledger can reconcile idle ownership.
// A caller-provided statistic or a replacement worker is not that observation.
export function sampledArtifactWorkerBytes(slot) {
  const known = workerSamples.get(slot);
  return known && known.worker === slot?.worker && known.sample === slot.memorySample
    ? known.residentBytes
    : null;
}
