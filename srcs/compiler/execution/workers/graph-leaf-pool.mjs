import { Worker } from "node:worker_threads";
import { deserializeError } from "../diagnostics.mjs";
import { sampleArtifactWorker, recordArtifactWorkerResultSample } from "./artifact-memory-ledger.mjs";
import { leafPayloadUnits } from "./graph-leaf-working-memory.mjs";

/** Fresh/unknown leaves keep their original base plus working P. A measured
 * owner can activate with incremental P and reconcile its actual next residency
 * before releasing P. Observations account memory; they never grant work. */
export class GraphLeafPool {
  constructor(workers, { baseBytes = 512 * 2 ** 20, onFailure } = {}) {
    this.limit = workers;
    this.baseBytes = baseBytes;
    this.onFailure = onFailure;
    this.slots = new Set();
    this.idle = new Set();
    this.affinities = new Map();
    this.quotes = new Map();
    this.retiring = new Set();
    this.measuring = new Set();
    this.reclaiming = null;
    this.usable = 0;
    this.next = 0;
    this.metrics = {
      created: 0,
      reused: 0,
      retired: 0,
      pressureRetired: 0,
      joined: 0,
      busy: 0,
      peakBusy: 0,
      baseBytes: 0,
      peakBaseBytes: 0,
      retirementMs: 0,
      idleSamples: 0,
      idleSampleFailures: 0,
      idleSampleReleasedBytes: 0,
      idlePeakResidentBytes: 0,
      idleFootprintRetirements: 0,
      idleNativeFixedBase: 0,
      idleSampleMs: 0,
      idleSampleResidentBytes: 0,
      idleObservedOverdraftBytes: 0,
      residentActivations: 0,
      residentActivationSavedBaseBytes: 0,
      activationSamples: 0,
      activationSampleMs: 0,
      activationRetirements: 0,
    };
  }
  removeIdle(slot) {
    this.idle.delete(slot);
    const own = this.affinities.get(slot.affinity);
    own?.delete(slot);
    if (own && !own.size) this.affinities.delete(slot.affinity);
  }
  addIdle(slot) {
    this.idle.add(slot);
    let own = this.affinities.get(slot.affinity);
    if (!own) this.affinities.set(slot.affinity, (own = new Set()));
    own.add(slot);
    this.quotes.clear();
  }
  quote({ affinity, residentActivation = false } = {}) {
    if (this.closed) return null;
    const key = affinity + ":" + Number(residentActivation);
    if (this.quotes.has(key)) return this.quotes.get(key);
    const slot = this.affinities.get(affinity)?.values().next().value ?? this.idle.values().next().value;
    const reduced =
      slot &&
      residentActivation &&
      !slot.retainsNativeService &&
      slot.sampledIdleEpoch === slot.idleEpoch &&
      slot.baseBytes > 0;
    const quote =
      slot || this.usable < this.limit
        ? {
            owner: slot,
            extraMemoryBytes: slot
              ? reduced
                ? 0
                : Math.max(0, this.baseBytes - slot.baseBytes)
              : this.baseBytes,
            commit: () => this.claim(slot, affinity, reduced),
          }
        : null;
    this.quotes.set(key, quote);
    return quote;
  }
  claim(slot, affinity, reduced = false) {
    if (this.closed || (slot ? !this.idle.has(slot) : this.usable >= this.limit))
      throw Error("stale graph leaf admission");
    const fresh = !slot;
    if (fresh) {
      slot = { pending: null, usable: true };
      this.slots.add(slot);
      this.usable++;
    } else this.removeIdle(slot);
    const claim = { pool: this, slot, fresh, reduced, release: () => this.releaseClaim(claim) };
    slot.claim = claim;
    slot.affinity = affinity;
    this.quotes.clear();
    return claim;
  }
  async releaseClaim(claim) {
    const { slot } = claim;
    if (slot.claim !== claim) return;
    if (slot.pending) throw Error("graph leaf claim released before its result");
    if (slot.dead) await this.retire(slot);
    slot.claim = null;
    if (!slot.worker) this.drop(slot);
    else if (!slot.closing && !slot.removed) {
      if (claim.used) slot.idleEpoch = (slot.idleEpoch ?? 0) + 1;
      this.addIdle(slot);
    }
  }
  releaseBase(slot) {
    if (!slot.base) return;
    const base = slot.base;
    slot.base = null;
    this.metrics.baseBytes -= slot.baseBytes;
    slot.baseBytes = 0;
    base.release();
  }
  drop(slot) {
    if (slot.removed) return;
    slot.removed = true;
    this.removeIdle(slot);
    this.slots.delete(slot);
    if (slot.usable) {
      slot.usable = false;
      this.usable--;
    }
    this.quotes.clear();
  }
  joined(slot) {
    if (slot.exited) return;
    slot.exited = true;
    slot.pending?.reject(slot.dead ?? Error("graph leaf exited before its result"));
    slot.pending = null;
    this.metrics.joined++;
    this.drop(slot);
    this.releaseBase(slot);
  }
  run(task, { admission, context, workingMemoryBytes } = {}) {
    const claim = admission;
    if (this.closed || claim?.pool !== this || claim.slot.removed || claim.slot.claim !== claim || claim.used)
      throw Error("graph leaf lacks its admitted slot");
    claim.used = true;
    const { slot } = claim;
    if (claim.fresh) {
      slot.base = context.retainMemory(this.baseBytes);
      slot.baseBytes = this.baseBytes;
      this.metrics.baseBytes += this.baseBytes;
      this.metrics.peakBaseBytes = Math.max(this.metrics.peakBaseBytes, this.metrics.baseBytes);
      try {
        slot.worker = new Worker(new URL("../../article/blocks/block-render-worker.mjs", import.meta.url));
      } catch (error) {
        this.drop(slot);
        this.releaseBase(slot);
        throw error;
      }
      this.metrics.created++;
      const fail = (error) => {
        slot.dead = error;
        slot.pending?.reject(error);
        slot.pending = null;
        this.removeIdle(slot);
        this.quotes.clear();
        if (!slot.claim) void this.retire(slot).catch((failure) => this.onFailure?.(failure));
      };
      slot.worker.on("error", fail);
      slot.worker.on("exit", (code) => {
        if (!slot.closing) fail(Error("graph leaf exited " + code));
        this.joined(slot);
      });
      slot.worker.on("messageerror", fail);
      slot.worker.on("message", (message) => {
        const p = slot.pending;
        if (!p || p.received || message.ticket !== p.ticket)
          return fail(Error("graph leaf result identity mismatch"));
        p.received = true;
        void this.finishResult(slot, p, message).catch((error) => {
          slot.dead ??= error;
          p.reject(error);
        });
      });
    } else {
      // This refill was part of the synchronous quote. Transfer its already
      // admitted bytes before dispatch. A measured R+P activation keeps its
      // current owner and transfers any actual growth before task P drains.
      const refill = claim.reduced ? 0 : Math.max(0, this.baseBytes - slot.baseBytes);
      if (refill) {
        context.retainMemory(refill, slot.base);
        slot.baseBytes += refill;
        this.metrics.baseBytes += refill;
        this.metrics.peakBaseBytes = Math.max(this.metrics.peakBaseBytes, this.metrics.baseBytes);
      }
      this.metrics.reused++;
      if (claim.reduced) {
        this.metrics.residentActivations++;
        this.metrics.residentActivationSavedBaseBytes += Math.max(0, this.baseBytes - slot.baseBytes);
      }
    }
    const completion = Promise.withResolvers(),
      ticket = this.next++;
    // Browser finally cleanup does not close the imported esbuild service.
    // Keep the old base for any slot with this unmeasured native child owner.
    if (task.kind === "reading-render-batch") slot.retainsNativeService = true;
    slot.pending = { ...completion, ticket, context };
    this.metrics.busy++;
    this.metrics.peakBusy = Math.max(this.metrics.peakBusy, this.metrics.busy);
    // Execution descriptor only: the source/semantic recipes select their
    // own fields. Both R and P remain owned until this result and any IO drain.
    const admittedWorkerBytes =
      !slot.retainsNativeService && Number.isSafeInteger(workingMemoryBytes) && workingMemoryBytes > 0
        ? slot.baseBytes + workingMemoryBytes
        : undefined;
    try {
      slot.worker.postMessage({ ...task, ticket, admittedWorkerBytes });
    } catch (error) {
      slot.dead = error;
      slot.pending = null;
      completion.reject(error);
    }
    return completion.promise.finally(() => {
      this.metrics.busy--;
    });
  }
  async finishResult(slot, pending, message) {
    // Every successful non-native completion keeps its current P until a real
    // sample reconciles the next resident owner, or until the worker has joined.
    // Full-base/fresh tasks must seed the next idle epoch too: a source task
    // otherwise ends the reduced-activation chain until another pressure sample.
    const retireCompleted = async () => {
      // The result has drained the worker message; keep the task claim/P while
      // joining, without treating this intentional exit as a lost response.
      slot.pending = null;
      this.metrics.activationRetirements++;
      await this.retire(slot);
    };
    try {
      if (slot.claim.reduced || (!message.error && !slot.retainsNativeService)) {
        const began = performance.now();
        const sampled =
          !message.error &&
          (recordArtifactWorkerResultSample(
            slot,
            slot.worker,
            message.ticket,
            message.workerMemoryStatistics,
          ) ||
            (await sampleArtifactWorker(slot)));
        this.metrics.activationSampleMs += performance.now() - began;
        this.metrics.activationSamples += Number(sampled);
        if (!slot.dead && !slot.closing && !slot.exited && !slot.removed && sampled) {
          const resultBytes = Math.max(1, leafPayloadUnits(message.value).units * 8);
          const { delta, retire } = pending.context.reconcileRetainedMemory(slot.base, slot, resultBytes);
          slot.baseBytes += delta;
          this.metrics.baseBytes += delta;
          this.metrics.peakBaseBytes = Math.max(this.metrics.peakBaseBytes, this.metrics.baseBytes);
          if (retire) await retireCompleted();
          else slot.sampledIdleEpoch = (slot.idleEpoch ?? 0) + 1;
        } else await retireCompleted();
      }
      if (slot.dead) throw slot.dead;
      slot.pending = null;
      if (message.error) pending.reject(deserializeError(message.error));
      else pending.resolve(message.value);
    } catch (error) {
      slot.dead ??= error;
      await this.retire(slot);
      slot.pending = null;
      pending.reject(error);
    }
  }
  retire(slot, { pressure = false } = {}) {
    if (slot.exited || slot.removed) return Promise.resolve();
    if (slot.retirement) return slot.retirement;
    this.removeIdle(slot);
    if (slot.usable) {
      slot.usable = false;
      this.usable--;
    }
    slot.closing = true;
    this.quotes.clear();
    if (!slot.worker) {
      this.drop(slot);
      return Promise.resolve();
    }
    this.metrics.retired++;
    this.metrics.pressureRetired += Number(pressure);
    const began = performance.now();
    this.retiring.add(slot);
    slot.retirement = Promise.resolve().then(async () => {
      try {
        await slot.worker.terminate();
        this.joined(slot);
      } finally {
        this.metrics.retirementMs += performance.now() - began;
        slot.retirement = null;
        this.retiring.delete(slot);
      }
    });
    return slot.retirement;
  }
  async measureIdle(slot) {
    const before = slot.baseBytes,
      began = performance.now();
    try {
      await new Promise((resolve) => setImmediate(resolve));
      const sampled = await sampleArtifactWorker(slot);
      this.metrics.idleSampleMs += performance.now() - began;
      if (this.closed || slot.dead || slot.closing || slot.exited || slot.removed)
        return before - slot.baseBytes;
      slot.sampledIdleEpoch = slot.sampleEpoch;
      if (!sampled) {
        this.metrics.idleSampleFailures++;
        return 0;
      }
      // The graph reads only the ledger's real sample for this same worker,
      // while the slot is excluded from both quotes and retirement selection.
      const delta = slot.base.reconcileIdle(slot);
      slot.baseBytes += delta;
      this.metrics.baseBytes += delta;
      this.metrics.peakBaseBytes = Math.max(this.metrics.peakBaseBytes, this.metrics.baseBytes);
      this.metrics.idleSamples++;
      this.metrics.idleSampleResidentBytes += slot.baseBytes;
      this.metrics.idlePeakResidentBytes = Math.max(this.metrics.idlePeakResidentBytes, slot.baseBytes);
      this.metrics.idleSampleReleasedBytes += Math.max(0, -delta);
      this.metrics.idleObservedOverdraftBytes += Math.max(0, delta);
      if (slot.baseBytes > this.baseBytes) {
        // The old estimate understated existing idle memory. Its full observed
        // charge is now visible, even above capacity, until this joined exit.
        this.metrics.idleFootprintRetirements++;
        await this.retire(slot);
      }
      return before - slot.baseBytes;
    } catch (error) {
      slot.dead ??= error;
      await this.retire(slot);
      throw error;
    } finally {
      slot.sampleInProgress = false;
      this.measuring.delete(slot);
      if (!this.closed && !slot.dead && !slot.closing && !slot.exited && !slot.removed && !slot.claim)
        this.addIdle(slot);
    }
  }
  idleBytesExcept(exclude) {
    let bytes = 0;
    for (const slot of this.idle) if (slot !== exclude) bytes += slot.baseBytes;
    return bytes;
  }
  retireMinimumIdle(requiredBytes, { exclude } = {}) {
    const available = [...this.idle]
      .filter((slot) => slot !== exclude)
      .sort((a, b) => b.baseBytes - a.baseBytes);
    if (available.reduce((sum, slot) => sum + slot.baseBytes, 0) < requiredBytes) return null;
    const victims = [];
    let bytes = 0;
    for (const slot of available) {
      victims.push(slot);
      bytes += slot.baseBytes;
      if (bytes >= requiredBytes) break;
    }
    // Mark the entire minimal set synchronously before any pump can quote it.
    return Promise.all(victims.map((slot) => this.retire(slot, { pressure: true })));
  }
  retireIdle(requiredBytes, { exclude } = {}) {
    if (this.closed || requiredBytes < 1) return null;
    if (this.reclaiming) return this.reclaiming;
    if (this.retiring.size) return Promise.all([...this.retiring].map((slot) => slot.retirement));
    // If even joined retirement cannot cover the gap, sampling cannot make
    // this admission progress. Do not create a zero-release pump/retry loop.
    if (this.idleBytesExcept(exclude) < requiredBytes) return null;
    const available = [...this.idle].filter((slot) => slot !== exclude);
    const samples = available.filter(
      (slot) => !slot.retainsNativeService && slot.sampledIdleEpoch !== slot.idleEpoch,
    );
    for (const slot of available)
      if (slot.retainsNativeService && slot.nativeReportedEpoch !== slot.idleEpoch) {
        slot.nativeReportedEpoch = slot.idleEpoch;
        this.metrics.idleNativeFixedBase++;
      }
    if (!samples.length) return this.retireMinimumIdle(requiredBytes, { exclude });
    // Exclusion happens synchronously, before the first sample yields. These
    // isolates still count as usable and keep their complete current charge.
    for (const slot of samples) {
      this.removeIdle(slot);
      slot.sampleInProgress = true;
      slot.sampleEpoch = slot.idleEpoch;
      this.measuring.add(slot);
    }
    this.quotes.clear();
    this.reclaiming = Promise.resolve()
      .then(async () => {
        // One failed sampler must not leave other observations detached from
        // graph drain or mutate ownership after the pool has been closed.
        const measured = await Promise.allSettled(samples.map((slot) => this.measureIdle(slot)));
        const errors = measured.filter((value) => value.status === "rejected").map((value) => value.reason);
        if (errors.length) throw new AggregateError(errors, "idle graph leaf observation failed");
        const released = measured.reduce((sum, value) => sum + value.value, 0);
        if (!this.closed && released < requiredBytes)
          await this.retireMinimumIdle(requiredBytes - released, { exclude });
      })
      .finally(() => {
        this.reclaiming = null;
      });
    return this.reclaiming;
  }
  counters() {
    const m = this.metrics;
    return {
      taskGraphLeafSlotsCreated: m.created,
      taskGraphLeafSlotsReused: m.reused,
      taskGraphLeafSlotsRetired: m.retired,
      taskGraphLeafPressureRetirements: m.pressureRetired,
      taskGraphLeafSlotsJoined: m.joined,
      taskGraphLeafPeakBusy: m.peakBusy,
      taskGraphLeafBaseBytes: m.baseBytes,
      taskGraphPeakLeafBaseBytes: m.peakBaseBytes,
      taskGraphLeafRetirementMs: m.retirementMs,
      taskGraphLeafIdleSamples: m.idleSamples,
      taskGraphLeafIdleSampleFailures: m.idleSampleFailures,
      taskGraphLeafIdleSampleReleasedBytes: m.idleSampleReleasedBytes,
      taskGraphLeafIdlePeakResidentBytes: m.idlePeakResidentBytes,
      taskGraphLeafIdleFootprintRetirements: m.idleFootprintRetirements,
      taskGraphLeafIdleNativeFixedBase: m.idleNativeFixedBase,
      taskGraphLeafIdleSampleMs: m.idleSampleMs,
      taskGraphLeafIdleSampleResidentBytes: m.idleSampleResidentBytes,
      taskGraphLeafIdleObservedOverdraftBytes: m.idleObservedOverdraftBytes,
      taskGraphLeafResidentActivations: m.residentActivations,
      taskGraphLeafResidentActivationSavedBaseBytes: m.residentActivationSavedBaseBytes,
      taskGraphLeafActivationSamples: m.activationSamples,
      taskGraphLeafActivationSampleMs: m.activationSampleMs,
      taskGraphLeafActivationRetirements: m.activationRetirements,
    };
  }
  async close() {
    this.closed = true;
    this.quotes.clear();
    // Terminate first so a pending observation wakes on worker exit; then join
    // the reclaim promise as well as every actual worker retirement.
    const all = await Promise.allSettled(
      [...this.slots].map((slot) => this.retire(slot)).concat(this.reclaiming ? [this.reclaiming] : []),
    );
    const errors = all.filter((value) => value.status === "rejected").map((value) => value.reason);
    if (errors.length) throw new AggregateError(errors, "graph leaf retirement failed");
  }
}
