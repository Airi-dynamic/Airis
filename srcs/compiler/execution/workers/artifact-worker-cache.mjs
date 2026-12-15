import {
  artifactResidentBytes,
  artifactHostBytes,
  artifactMinimumBytes,
  orderedArtifactSlots,
  sampleArtifactWorker,
} from "./artifact-memory-ledger.mjs";
/** Retains idle, measured workers under the command's actual remaining lease.
 * Useful state is selected by input affinity and recent work, not peak size. */
export class ArtifactWorkerCache {
  constructor({ maxWorkers = Infinity } = {}) {
    if (maxWorkers !== Infinity && (!Number.isSafeInteger(maxWorkers) || maxWorkers < 0))
      throw Error("invalid retained worker policy");
    this.maxWorkers = maxWorkers;
    this.slots = new Set();
    this.key = null;
    this.leased = false;
  }
  get reservedBytes() {
    return [...this.slots].reduce((sum, slot) => sum + artifactResidentBytes(slot), 0);
  }
  get residentFloorBytes() {
    return artifactHostBytes(this.slots) + this.reservedBytes;
  }
  minimumBytesFor(tasks, { baseBytes = 0 } = {}) {
    return artifactMinimumBytes(this.slots, tasks, { baseBytes });
  }
  keep(slots, plan, { preferredInputs = new Set(), baseBytes = artifactHostBytes(slots) } = {}) {
    const retained = new Set(),
      budget = Math.max(0, plan.memoryBytes - baseBytes);
    let used = 0;
    for (const slot of orderedArtifactSlots(slots, preferredInputs)) {
      const resident = artifactResidentBytes(slot);
      if (
        slot.dead ||
        slot.retiring ||
        slot.busy ||
        retained.size >= Math.min(this.maxWorkers, plan.workers) ||
        used + resident > budget
      )
        continue;
      retained.add(slot);
      used += resident;
    }
    return retained;
  }
  async reconfigure(plan) {
    if (this.leased) throw Error("cannot reconfigure an active worker cache");
    this.leased = true;
    try {
      return await this.#trim(plan);
    } finally {
      this.leased = false;
    }
  }
  async #trim(plan, options) {
    await Promise.all(
      [...this.slots].filter((slot) => !slot.busy && !slot.retiring && !slot.dead).map(sampleArtifactWorker),
    );
    const retained = this.keep(this.slots, plan, options);
    let retired = 0;
    for (const slot of this.slots)
      if (!retained.has(slot)) {
        slot.retiring = true;
        await slot.worker.terminate();
        this.slots.delete(slot);
        retired++;
      }
    return retired;
  }
  async reclaim(neededBytes, { memoryBytes, workers = Infinity } = {}) {
    if (this.leased) throw Error("cannot reclaim an active worker cache");
    if (!Number.isSafeInteger(neededBytes) || neededBytes < 0)
      throw Error("invalid retained memory reclamation");
    const before = this.reservedBytes,
      baseBytes = artifactHostBytes(this.slots);
    const target = Math.max(0, before - neededBytes);
    this.leased = true;
    try {
      return await this.#trim(
        { workers, memoryBytes: Math.min(memoryBytes ?? Infinity, baseBytes + target) },
        { baseBytes },
      );
    } finally {
      this.leased = false;
    }
  }
  async borrow(url, key, plan) {
    if (this.leased) throw Error("worker cache requires serial ownership");
    if (typeof key !== "string") throw Error("worker cache requires an explicit runtime key");
    const identity = `${url.href}\n${key}`;
    this.leased = true;
    try {
      if (this.key !== identity) {
        await this.#clear();
        this.key = identity;
      }
      await this.#trim(plan);
      const slots = this.slots;
      this.slots = new Set();
      return slots;
    } catch (error) {
      this.leased = false;
      throw error;
    }
  }
  release(slots) {
    if (!this.leased) throw Error("worker cache release without ownership");
    for (const slot of slots) slot.onFailure = null;
    this.slots = slots;
    this.leased = false;
  }
  async clear() {
    if (this.leased) throw Error("cannot clear an active worker cache");
    this.leased = true;
    try {
      await this.#clear();
    } finally {
      this.leased = false;
    }
  }
  async #clear() {
    await Promise.all(
      [...this.slots].map(async (slot) => {
        slot.retiring = true;
        await slot.worker.terminate();
        this.slots.delete(slot);
      }),
    );
    this.key = null;
  }
}
