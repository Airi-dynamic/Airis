import { Worker } from "node:worker_threads";
import { deserializeError } from "../../execution/diagnostics.mjs";
import { sampleArtifactWorker } from "../../execution/workers/artifact-memory-ledger.mjs";

const MiB = 2 ** 20,
  BASE = 256 * MiB;

/** One command's reclaimable, completion-order search preparation. Isolates
 * and completed outputs each keep their own graph memory owner. Retention is
 * bounded and reclaimable even while a final collection is queued: the final
 * task's admission quote computes P-R afresh and pins R only in commit(). */
export class SearchDocumentPreparation {
  constructor({ graph, leaves, cacheRoot, algorithmKey, plan, collections, signal }) {
    Object.assign(this, { graph, leaves, cacheRoot, algorithmKey, plan, signal });
    this.collections = new Map(collections.map((id) => [id, new Map()]));
    this.entries = new Set();
    this.slots = new Set();
    this.retiring = new Set();
    this.next = 0;
    this.reservedOutputs = 0;
    this.retainedBytes = 0;
    this.pinnedBytes = 0;
    this.retentionRevision = 0;
    this.retainedLimit = Math.floor(graph.memoryBytes / 4);
    this.workerCapacity = Math.min(plan.memoryBytes / 4, graph.memoryBytes);
    this.creditedEntries = new WeakMap();
    this.preparations = new WeakSet();
    this.activeCollections = 0;
    this.originalReclaim = graph.reclaimMemory;
    this.reclaim = (request) => this.reclaimMemory(request);
    graph.reclaimMemory = this.reclaim;
    this.metrics = {
      offered: 0,
      prepared: 0,
      reclaimed: 0,
      reclaimedForPreparation: 0,
      reclaimedForCollection: 0,
      oversized: 0,
      missing: 0,
      skipped: 0,
      workers: 0,
      workerReuses: 0,
      peakSlots: 0,
      peakRetainedBytes: 0,
      preparationMs: 0,
      idleSamples: 0,
      idleSampleFailures: 0,
      idlePeakResidentBytes: 0,
      idleRetirements: 0,
    };
  }
  offer(collection, reference) {
    const documents = this.collections.get(collection);
    if (!documents || !reference || this.closed || !Number.isSafeInteger(reference.blockCount)) return;
    const prior = documents.get(reference.relative);
    if (prior) {
      if (prior.reference.body !== reference.body)
        throw Error("search projection changed after preparation offer");
      return;
    }
    const outputLimit = Math.min(this.retainedLimit, 64 * MiB + reference.blockCount * 8192);
    const working = Math.min(
      this.workerCapacity - BASE - outputLimit,
      128 * MiB + reference.blockCount * 24576,
    );
    if (working < 1 || working + outputLimit + BASE > this.graph.memoryBytes) return;
    const entry = {
      collection,
      reference: { ...reference },
      outputLimit,
      working,
      value: null,
      owner: null,
      bytes: 0,
      pinned: false,
    };
    this.entries.add(entry);
    documents.set(reference.relative, entry);
    this.metrics.offered++;
    const admission = {
      quote: () => {
        const retainedLimit = Math.min(
          outputLimit,
          this.retainedLimit - this.reservedOutputs - this.retainedBytes,
        );
        if (retainedLimit < 1) return { extraMemoryBytes: 0, commit: () => ({ skip: true, release() {} }) };
        const slot = [...this.slots].find((slot) => !slot.claimed && !slot.closing);
        if (!slot && this.slots.size >= this.graph.workers) return null;
        return {
          owner: slot,
          extraMemoryBytes: retainedLimit + (slot ? 0 : BASE),
          commit: () => {
            if (slot && (slot.claimed || slot.closing)) throw Error("stale search preparation admission");
            const selected = slot ?? { claimed: false, closing: false };
            if (!slot) {
              this.slots.add(selected);
              this.metrics.peakSlots = Math.max(this.metrics.peakSlots, this.slots.size);
            }
            selected.claimed = true;
            this.reservedOutputs += retainedLimit;
            let released = false;
            return {
              slot: selected,
              fresh: !slot,
              retainedLimit,
              release: () => {
                if (released) return;
                released = true;
                this.reservedOutputs -= retainedLimit;
                selected.claimed = false;
                if (!selected.worker) this.slots.delete(selected);
                this.graph.pump();
              },
            };
          },
        };
      },
    };
    this.preparations.add(admission);
    entry.done = this.graph
      .run(
        {
          id: "search-prepare:" + collection + ":" + reference.relative,
          cpu: 1,
          memoryBytes: working,
          tier: 1,
          admission,
        },
        async (context) => {
          const claim = context.admission;
          if (claim.skip) {
            this.metrics.skipped++;
            return;
          }
          try {
            const result = await this.runWorker(entry, claim, context);
            this.signal?.throwIfAborted();
            this.metrics.oversized += Number(Boolean(result.oversized));
            this.metrics.missing += Number(Boolean(result.missing));
            if (!result.value) return;
            if (!Number.isSafeInteger(result.bytes) || result.bytes < 1 || result.bytes > claim.retainedLimit)
              throw Error("search preparation exceeded its retained owner");
            entry.owner = context.retainMemory(result.bytes);
            entry.bytes = result.bytes;
            entry.value = result.value;
            this.retainedBytes += result.bytes;
            this.retentionRevision++;
            this.metrics.prepared++;
            this.metrics.preparationMs += result.preparationMs;
            this.metrics.peakRetainedBytes = Math.max(this.metrics.peakRetainedBytes, this.retainedBytes);
          } finally {
            try {
              await this.settleIdleWorker(claim.slot);
            } finally {
              claim.release();
            }
          }
        },
      )
      .catch((error) => {
        this.graph.stop(error);
        throw error;
      });
    // Completion callbacks never await this independent graph branch.
    void entry.done.catch(() => {});
  }
  async settleIdleWorker(slot) {
    if (!this.slots.has(slot) || !slot.worker) return;
    if (slot.closing) {
      await slot.retirement;
      return;
    }
    // Keep the full working lease while the worker drops its handler's
    // projection and record graph. Inaccessibility alone does not free V8
    // residency; observe heap/code/external before reducing to its base.
    await new Promise((resolve) => setImmediate(resolve));
    const sampled = await sampleArtifactWorker(slot);
    this.metrics.idleSamples += Number(sampled);
    this.metrics.idleSampleFailures += Number(!sampled);
    if (sampled)
      this.metrics.idlePeakResidentBytes = Math.max(this.metrics.idlePeakResidentBytes, slot.residentBytes);
    if (!sampled || slot.residentBytes > BASE) {
      this.metrics.idleRetirements++;
      await this.retire(slot);
    }
  }
  runWorker(entry, claim, context) {
    const slot = claim.slot;
    if (claim.fresh) {
      slot.base = context.retainMemory(BASE);
      try {
        slot.worker = new Worker(new URL("./search-document-preparation-worker.mjs", import.meta.url), {
          resourceLimits: { maxOldGenerationSizeMb: Math.floor(this.workerCapacity / MiB) },
          env: {
            ...process.env,
            AIRI_COMPILER_RESOURCES: JSON.stringify({
              ...this.plan,
              workers: 1,
              compression: 1,
              io: Math.min(this.plan.io, 4),
              memoryBytes: this.workerCapacity,
            }),
          },
        });
      } catch (error) {
        this.slots.delete(slot);
        slot.base.release();
        slot.base = null;
        throw error;
      }
      this.metrics.workers++;
      const fail = (error) => {
        slot.failure ??= error;
        if (!slot.closing) void this.retire(slot).catch((failure) => this.graph.stop(failure));
      };
      slot.worker.on("error", fail);
      slot.worker.on("messageerror", fail);
      slot.worker.on("exit", (code) => {
        if (!slot.closing) slot.failure ??= Error("search preparation worker exited " + code);
        slot.pending?.reject(slot.failure ?? Error("search preparation worker stopped"));
        slot.pending = null;
        slot.base?.release();
        slot.base = null;
        this.slots.delete(slot);
      });
      slot.worker.on("message", (message) => {
        const pending = slot.pending;
        if (!pending || message.ticket !== pending.ticket)
          return fail(Error("search preparation result identity mismatch"));
        slot.pending = null;
        if (message.error) pending.reject(deserializeError(message.error));
        else pending.resolve(message);
      });
    } else this.metrics.workerReuses++;
    this.signal?.throwIfAborted();
    const completion = Promise.withResolvers(),
      ticket = this.next++;
    slot.pending = { ...completion, ticket };
    const abort = () => {
      slot.failure ??= this.signal.reason;
      void this.retire(slot);
    };
    this.signal?.addEventListener("abort", abort, { once: true });
    try {
      slot.worker.postMessage({
        ticket,
        cacheRoot: this.cacheRoot,
        reference: entry.reference,
        retainedLimit: claim.retainedLimit,
      });
    } catch (error) {
      slot.failure = error;
      void this.retire(slot);
    }
    return completion.promise.finally(() => this.signal?.removeEventListener("abort", abort));
  }
  async seal(collection, references) {
    const entries = this.collections.get(collection);
    if (!entries) return;
    const settled = await Promise.allSettled([...entries.values()].map((entry) => entry.done));
    const failed = settled.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
    this.signal?.throwIfAborted();
    for (const reference of references) {
      const entry = entries.get(reference.relative);
      if (entry && (entry.reference.body !== reference.body || entry.reference.storage !== reference.storage))
        throw Error("search preparation does not match current projection");
    }
  }
  admission(collection, references, peakBytes) {
    const entries = this.collections.get(collection);
    if (!entries) return null;
    // This admission owns a sealed collection and a fixed peak. CPU and
    // unrelated graph memory transitions cannot change the credited packets.
    let revision, cached;
    const selected = () => {
      const values = [];
      let retained = 0;
      for (const ref of references) {
        const entry = entries.get(ref.relative);
        if (entry?.value && !entry.pinned && retained + entry.bytes < peakBytes) {
          values.push(entry);
          retained += entry.bytes;
        }
      }
      return values;
    };
    return {
      quote: () => {
        if (revision === this.retentionRevision) return cached;
        const current = selected(),
          retained = current.reduce((sum, entry) => sum + entry.bytes, 0);
        const quote = {
          extraMemoryBytes: peakBytes - retained - 1,
          commit: () => {
            this.retentionRevision++;
            const values = current.map((entry) => {
              if (!entry.value || entry.pinned) throw Error("stale prepared search ownership");
              entry.pinned = true;
              const value = {
                reference: entry.reference,
                algorithmKey: this.algorithmKey,
                value: entry.value,
              };
              entry.value = null;
              return value;
            });
            this.pinnedBytes += retained;
            this.activeCollections++;
            let released = false;
            return {
              values,
              retainedBytes: retained,
              release: () => {
                if (released) return;
                released = true;
                this.pinnedBytes -= retained;
                this.activeCollections--;
                values.length = 0;
                for (const entry of current) {
                  entry.pinned = false;
                  this.releaseEntry(entry);
                }
              },
            };
          },
        };
        this.creditedEntries.set(quote, { entries: new Set(current), bytes: retained });
        revision = this.retentionRevision;
        cached = quote;
        return quote;
      },
    };
  }
  releaseEntry(entry) {
    entry.value = null;
    if (!entry.owner) return;
    this.retainedBytes -= entry.bytes;
    this.retentionRevision++;
    entry.owner.release();
    entry.owner = null;
    entry.bytes = 0;
  }
  reclaimMemory(request) {
    // A request can reach us before its admission is quoted (its base alone
    // may be blocked). Keep only that fixed base+headroom across awaits: the
    // requesting hot slot, credited R and graph capacity can all change.
    const baseBytes =
      request.requiredBytes +
      this.graph.memoryBytes -
      this.graph.memory -
      (request.quote?.extraMemoryBytes ?? 0);
    const current = () => {
      if (this.closed || this.graph.failure || this.signal?.aborted || request.isPending?.() === false)
        return null;
      const quote = request.admission ? request.admission.quote() : request.quote;
      if (request.admission && !quote) return null;
      const requiredBytes =
        this.graph.memory + baseBytes + (quote?.extraMemoryBytes ?? 0) - this.graph.memoryBytes;
      return requiredBytes > 0 ? { ...request, quote, requiredBytes } : null;
    };
    const advance = (afterLeaves = false) => {
      const state = current();
      if (!state) return null;
      // Completed packets are coordinator-owned. Joining an idle isolate
      // releases its independent base without throwing away that useful work.
      if (this.retiring.size) return Promise.all([...this.retiring]).then(() => advance(afterLeaves));
      const retirements = [];
      let retiringBytes = 0;
      for (const slot of this.slots) {
        if (slot.claimed || slot.closing || slot === state.quote?.owner) continue;
        retirements.push(this.retire(slot));
        retiringBytes += BASE;
        if (retiringBytes >= state.requiredBytes) break;
      }
      if (retirements.length) return Promise.all(retirements).then(() => advance(afterLeaves));
      if (!afterLeaves) {
        const original = this.originalReclaim?.(state);
        // A leaf reclaimer can finish without releasing bytes (measurement,
        // or an excluded idle slot). Continue once, rather than retrying it
        // forever or assuming that its nominal gap was actually covered.
        if (original) return Promise.resolve(original).then(() => advance(true));
      }
      if (!this.retainedBytes) return null;
      let released = false;
      // Skipping a pinned, absent or already credited packet changes neither
      // ownership nor the gap. Requote only after a release or an async join.
      let remaining = current();
      if (!remaining) return null;
      // A large pending task may still be blocked by live producers after
      // retiring every idle leaf and uncredited packet. Keep completed work
      // until reclaim can actually let this task run. A release or a newly
      // idle leaf pumps admission again with the current owners and quote.
      const ownPackets = this.creditedEntries.get(remaining.quote);
      const preparation = this.preparations.has(request.admission);
      // A preparation needs no other task to finish its current packet. An
      // admitted collection can await its own page delivery, never another
      // collection's search. Let those leases return working memory before
      // evicting packets for a sibling. Page and navigation work can still
      // reclaim immediately, including when the search is waiting on them.
      if ((preparation || ownPackets) && (this.reservedOutputs || this.activeCollections)) return null;
      const credited = ownPackets?.bytes ?? 0;
      const available = this.retainedBytes - this.pinnedBytes - credited;
      if (
        available <= 0 ||
        (this.leaves &&
          available + this.leaves.idleBytesExcept(remaining.quote?.owner) < remaining.requiredBytes)
      )
        return null;
      for (const entry of this.entries) {
        if (!remaining) break;
        // Its own P-R credit is not reclaimable progress: releasing those R
        // bytes raises the next quote by exactly the same number of bytes.
        if (entry.pinned || !entry.owner || this.creditedEntries.get(remaining.quote)?.entries.has(entry))
          continue;
        this.releaseEntry(entry);
        this.metrics.reclaimed++;
        if (preparation) this.metrics.reclaimedForPreparation++;
        if (ownPackets) this.metrics.reclaimedForCollection++;
        released = true;
        // Releasing one foreign packet can make the remaining gap small
        // enough for the leaf pool's complete-gap retirement rule. Reopen
        // that opportunity only after real R progress, never by retrying a
        // measurement/zero-release Promise on its own.
        remaining = current();
        if (remaining) {
          const original = this.originalReclaim?.(remaining);
          if (original) return Promise.resolve(original).then(() => advance(true));
        }
      }
      return released ? Promise.resolve() : null;
    };
    return advance();
  }
  retire(slot) {
    if (slot.retirement) return slot.retirement;
    slot.closing = true;
    slot.retirement = slot.worker.terminate().finally(() => this.retiring.delete(slot.retirement));
    this.retiring.add(slot.retirement);
    return slot.retirement;
  }
  counters() {
    return Object.fromEntries(
      Object.entries(this.metrics).map(([key, value]) => [
        "searchDocumentPreparation" + key[0].toUpperCase() + key.slice(1),
        value,
      ]),
    );
  }
  async close() {
    this.closed = true;
    await Promise.allSettled([...this.entries].map((entry) => entry.done));
    const settled = await Promise.allSettled(
      [...this.slots].map((slot) => this.retire(slot)).concat([...this.retiring]),
    );
    for (const entry of this.entries) this.releaseEntry(entry);
    if (this.graph.reclaimMemory === this.reclaim) this.graph.reclaimMemory = this.originalReclaim;
    const errors = settled.filter((result) => result.status === "rejected").map((result) => result.reason);
    if (errors.length) throw new AggregateError(errors, "search preparation worker close failed");
  }
}
