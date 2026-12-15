import { GraphProgress } from "../../../platform/graph-progress.mjs";
import { sampledArtifactWorkerBytes } from "../workers/artifact-memory-ledger.mjs";
// Keep retained capabilities outside start()'s scope: an idle owner must not
// retain a completed task's execute closure or source AST.
function createRetainedMemoryOwner(graph, bytes) {
  const retained = { bytes, released: false };
  const owner = {
    reconcileIdle: (slot) => {
      const observed = sampledArtifactWorkerBytes(slot);
      if (
        retained.released ||
        slot?.base !== owner ||
        !slot.sampleInProgress ||
        slot.claim ||
        slot.pending ||
        slot.dead ||
        slot.closing ||
        slot.exited ||
        slot.removed ||
        slot.sampleEpoch !== slot.idleEpoch ||
        slot.retainsNativeService ||
        observed === null
      )
        throw Error("invalid idle memory observation");
      const delta = observed - retained.bytes;
      if (
        !Number.isSafeInteger(graph.memory + delta) ||
        !Number.isSafeInteger(graph.retainedMemoryBytes + delta)
      )
        throw Error("idle memory observation overflow");
      // A positive delta discovers existing memory; it grants no allocation.
      // Admission sees any overage, while resumptions and joined cleanup may
      // still proceed. The pool immediately retires an oversized idle owner.
      retained.bytes = observed;
      graph.retainedMemoryBytes += delta;
      graph.memory += delta;
      graph.peakMemory = Math.max(graph.peakMemory, graph.memory);
      if (delta) graph.pump();
      return delta;
    },
    release: () => {
      if (retained.released) return;
      retained.released = true;
      graph.retainedMemoryOwners.delete(owner);
      graph.retainedMemoryBytes -= retained.bytes;
      graph.memory -= retained.bytes;
      retained.bytes = 0;
      graph.pump();
    },
  };
  graph.retainedMemoryOwners.set(owner, retained);
  return owner;
}
/** One build owns this graph. CPU leases cover runnable computation; memory
 * remains charged while a task waits. Estimates are reservations, not RSS. */
export class TaskGraph {
  constructor({
    workers,
    memoryBytes,
    onEvent = () => {},
    signal,
    agingMs = 1000,
    collectErrors = false,
    reclaimMemory,
    expandMemory,
    maximumMemoryBytes = memoryBytes,
    memoryExpansionIntervalMs = 1000,
    externalResources = () => ({ cpu: 0, memoryBytes: 0 }),
    onResourcesChanged = () => {},
  }) {
    if (
      !Number.isSafeInteger(workers) ||
      workers < 1 ||
      !Number.isSafeInteger(memoryBytes) ||
      memoryBytes < 1
    )
      throw Error("invalid task graph budget");
    this.workers = workers;
    this.memoryBytes = memoryBytes;
    if (
      !Number.isSafeInteger(maximumMemoryBytes) ||
      maximumMemoryBytes < memoryBytes ||
      !Number.isFinite(memoryExpansionIntervalMs) ||
      memoryExpansionIntervalMs < 1 ||
      (expandMemory !== undefined && typeof expandMemory !== "function")
    )
      throw Error("invalid graph memory expansion");
    this.maximumMemoryBytes = maximumMemoryBytes;
    this.expandMemory = expandMemory;
    this.memoryExpansionIntervalMs = memoryExpansionIntervalMs;
    this.memoryExpansionAfter = 0;
    this.memoryExpansion = null;
    this.memoryRetry = null;
    this.memoryExpansionAbort = new AbortController();
    this.memoryExpansionAttempts = 0;
    this.memoryExpansionGrowths = 0;
    this.memoryExpansionBytes = 0;
    this.agingMs = agingMs;
    this.onEvent = onEvent;
    this.externalResources = externalResources;
    this.onResourcesChanged = onResourcesChanged;
    this.progress = new GraphProgress(this);
    this.origin = process.hrtime.bigint();
    this.cpu = 0;
    this.memory = 0;
    this.peakCpu = 0;
    this.peakMemory = 0;
    this.sequence = 0;
    this.queue = [];
    this.zeroCpuQueued = 0;
    this.peakQueued = 0;
    this.scheduleNs = 0n;
    this.running = new Set();
    this.pending = new Set();
    this.ids = new Set();
    this.groups = new Map();
    this.documentBackfillHolders = new Set();
    this.errors = [];
    this.collectErrors = collectErrors;
    this.failure = null;
    this.reclaimMemory = reclaimMemory;
    this.reclaiming = null;
    this.retainedMemoryBytes = 0;
    this.retainedMemoryOwners = new WeakMap();
    this.closed = false;
    this.signal = signal;
    this.abort = () => this.stop(signal.reason ?? new DOMException("build aborted", "AbortError"));
    signal?.addEventListener("abort", this.abort, { once: true });
    if (signal?.aborted) this.abort();
  }
  event(task, type, extra = {}) {
    const event = {
      id: task.id,
      type,
      clock: "process.hrtime.bigint",
      atNs: process.hrtime.bigint().toString(),
      cpu: this.cpu,
      memoryBytes: this.memory,
      ...extra,
    };
    this.onEvent(event);
    this.onResourcesChanged();
    try {
      this.progress.event(event);
    } catch {
      /* Observation only. */
    }
  }
  run(spec, execute) {
    return this.#run(spec, execute).completion.promise;
  }
  #run(spec, execute, memoryOwner) {
    if (memoryOwner && (!memoryOwner.active || memoryOwner.cpuChildrenClosed || memoryOwner.memoryOwner))
      throw Error("CPU child requires a live allocating parent");
    if (this.closed) throw Error("task graph is closed");
    const {
      id,
      cpu = 1,
      memoryBytes = 1,
      memoryHeadroom = 0,
      memoryAdmissionClass,
      priority = 0,
      resumePriority = priority,
      tier = 0,
      resumeTier = tier,
      agingEpochNs,
      order = this.sequence,
      dependencies = [],
      group,
      groupLimit = this.workers,
      admission,
      failFast = false,
    } = spec;
    if (!id || this.ids.has(id)) throw Error("duplicate or missing task identity: " + id);
    if (typeof failFast !== "boolean") throw Error("invalid task failure policy: " + id);
    if (
      !Number.isSafeInteger(cpu) ||
      cpu < 0 ||
      cpu > this.workers ||
      !Number.isSafeInteger(memoryBytes) ||
      memoryBytes < (memoryOwner ? 0 : 1) ||
      memoryBytes > this.memoryBytes ||
      !Number.isSafeInteger(memoryHeadroom) ||
      memoryHeadroom < 0 ||
      memoryBytes + memoryHeadroom > this.memoryBytes ||
      (agingEpochNs !== undefined &&
        (typeof agingEpochNs !== "bigint" || agingEpochNs < 0n || agingEpochNs > process.hrtime.bigint()))
    )
      throw Object.assign(Error("task exceeds graph budget: " + id), {
        code: "TASK_GRAPH_CAPACITY",
        details: {
          id,
          cpu,
          memoryBytes,
          memoryHeadroom,
          workers: this.workers,
          capacityBytes: this.memoryBytes,
        },
      });
    if (group) {
      if (!Number.isSafeInteger(groupLimit) || groupLimit < 1) throw Error("invalid task group limit");
      const existing = this.groups.get(group);
      if (existing && existing.limit !== groupLimit) throw Error("inconsistent task group limit");
      if (!existing) this.groups.set(group, { active: 0, limit: groupLimit });
    }
    this.ids.add(id);
    try {
      this.progress.add(id);
    } catch {
      /* Observation only. */
    }
    const task = {
      id,
      cpu,
      memoryBytes,
      memoryHeadroom,
      memoryAdmissionClass,
      priority,
      resumePriority,
      tier,
      resumeTier,
      agingEpochNs,
      order,
      group,
      sequence: this.sequence++,
      execute,
      failFast,
      held: false,
      admission,
      extraMemoryBytes: 0,
      memoryOwner,
      cpuChildren: new Set(),
      cpuChildrenClosed: false,
      cpuFinished: memoryOwner ? Promise.withResolvers() : null,
    };
    if (memoryOwner) memoryOwner.cpuChildren.add(task);
    const completion = Promise.withResolvers();
    task.completion = completion;
    this.pending.add(task);
    completion.promise.then(
      () => {
        this.pending.delete(task);
        if (!task.started) this.finishCpuChild(task);
      },
      () => {
        this.pending.delete(task);
        if (!task.started) this.finishCpuChild(task);
      },
    );
    // Dependencies are logical edges and reserve no resources.
    const ready = Promise.all(dependencies)
      .then(() => {
        if (this.failure) throw this.failure;
        if (task.cpuCanceled || task.memoryOwner?.cpuChildrenClosed)
          throw task.cpuCanceled ?? Error("CPU child owner finished");
        task.readyNs = process.hrtime.bigint();
        this.event(task, "ready");
        this.enqueue({ task, resume: false });
        this.pump();
      })
      .catch((error) => {
        if (!this.failure) {
          this.errors.push({ order: task.order, sequence: task.sequence, error });
          if (task.failFast || !this.collectErrors) this.stop(error);
        }
        completion.reject(error);
      });
    void ready;
    // Internal handler prevents a fast failing node becoming unhandled before
    // its consumer is attached. The original returned promise still rejects.
    completion.promise.catch(() => {});
    return task;
  }
  enqueue(entry) {
    const task = entry.task;
    entry.tier = entry.resume ? task.resumeTier : task.tier;
    // All tasks age at the same rate. The current-time term is common and
    // cancels, so queue order never requires a full re-sort at admission.
    entry.rank =
      (entry.resume ? task.resumePriority : task.priority) -
      Number((task.agingEpochNs ?? task.readyNs) - this.origin) / 1e6 / this.agingMs;
    const before = (other) =>
      entry.tier > other.tier ||
      (entry.tier === other.tier &&
        (entry.rank > other.rank || (entry.rank === other.rank && task.sequence < other.task.sequence)));
    let lo = 0,
      hi = this.queue.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (before(this.queue[mid])) hi = mid;
      else lo = mid + 1;
    }
    this.queue.splice(lo, 0, entry);
    if (task.cpu === 0) this.zeroCpuQueued++;
    this.peakQueued = Math.max(this.peakQueued, this.queue.length);
  }
  nextDocumentDemand() {
    if (this.closed || this.failure) return null;
    const external = this.externalResources();
    for (const { task, resume } of this.queue) {
      if (resume || task.memoryOwner || task.memoryAdmissionClass !== "document") continue;
      const group = this.groups.get(task.group);
      if ((group && group.active >= group.limit) || this.cpu + external.cpu + task.cpu > this.workers)
        continue;
      const quote = task.admission?.quote();
      if (task.admission && !quote) continue;
      // This is the same uncommitted quotation used by pumpReady, including
      // its real producer headroom. It owns neither CPU nor memory and cannot
      // nominate a document whose dependencies/frontier are still unavailable.
      return {
        id: task.id,
        memoryBytes: task.memoryBytes + task.memoryHeadroom + (quote?.extraMemoryBytes ?? 0),
      };
    }
    return null;
  }
  observeCpuWait() {
    const task = this.queue[0]?.task;
    if (!task || task.observedWait === "等待 CPU 配额") return;
    task.observedWait = "等待 CPU 配额";
    try {
      this.progress?.event({ type: "admission-wait", id: task.id, reason: task.observedWait });
    } catch {
      /* Observation only. */
    }
  }
  clearMemoryRetry() {
    if (this.memoryRetry !== null) clearTimeout(this.memoryRetry);
    this.memoryRetry = null;
  }
  pump() {
    // A wave of dependency completions enqueues in adjacent microtasks. Scan
    // the ready queue once after that wave instead of rescanning its blocked
    // tail for every ready leaf. Claims remain synchronous in pumpReady, so
    // the next admitted task always sees all earlier resource reservations.
    if (this.pumpPending || this.failure || this.closed) return;
    this.pumpPending = true;
    queueMicrotask(() => {
      this.pumpPending = false;
      try {
        this.pumpReady();
      } catch (error) {
        this.stop(error);
      }
    });
  }
  requestMemoryExpansion(task, requiredBytes) {
    if (this.reclaiming || this.memoryExpansion) return true;
    if (!this.expandMemory || this.closed || this.failure || this.memoryBytes >= this.maximumMemoryBytes)
      return false;
    // Only an otherwise-runnable, memory-blocked candidate arms this retry.
    // Host headroom can change without a task event; a no-growth admission
    // must wait rather than spin through the queue and memory lease writes.
    const wait = this.memoryExpansionAfter - performance.now();
    if (wait > 0) {
      this.memoryRetry ??= setTimeout(() => {
        this.memoryRetry = null;
        this.pump();
      }, wait);
      return true;
    }
    this.memoryExpansionAfter = performance.now() + this.memoryExpansionIntervalMs;
    this.memoryExpansionAttempts++;
    const signal = this.signal
      ? AbortSignal.any([this.signal, this.memoryExpansionAbort.signal])
      : this.memoryExpansionAbort.signal;
    const expansion = Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return this.expandMemory({
          memoryBytes: this.memoryBytes,
          requiredBytes,
          maximumMemoryBytes: this.maximumMemoryBytes,
          signal,
        });
      })
      .then((capacity) => {
        if (this.closed || this.failure || signal.aborted || capacity == null) return;
        if (
          !Number.isSafeInteger(capacity) ||
          capacity < this.memoryBytes ||
          capacity > this.maximumMemoryBytes
        )
          throw Error("invalid expanded graph memory capacity");
        const previousMemoryBytes = this.memoryBytes;
        this.memoryBytes = capacity;
        if (capacity > previousMemoryBytes) {
          this.memoryExpansionGrowths++;
          this.memoryExpansionBytes += capacity - previousMemoryBytes;
          this.event(task, "memory-capacity-expanded", { previousMemoryBytes, capacityBytes: capacity });
        }
      })
      .catch((error) => {
        if (this.closed || this.failure) return;
        this.errors.push({ order: task.order, sequence: task.sequence, error });
        this.stop(error);
      })
      .finally(() => {
        if (this.memoryExpansion === expansion) this.memoryExpansion = null;
        if (this.reclaiming === expansion) this.reclaiming = null;
        this.memoryExpansionAfter = performance.now() + this.memoryExpansionIntervalMs;
        if (!this.closed) this.pump();
      });
    // One owned resource-transition slot serializes real leaf retirement and
    // host lease mutation. Drain holds this promise through cancellation.
    this.memoryExpansion = expansion;
    this.reclaiming = expansion;
    return true;
  }
  pumpReady() {
    if (this.pumping || this.failure || this.closed) return;
    this.clearMemoryRetry();
    if (this.cpu === this.workers && !this.zeroCpuQueued) {
      this.observeCpuWait();
      return;
    }
    this.pumping = true;
    const schedulingStarted = process.hrtime.bigint();
    try {
      // Execution fairness only. Pending memory-heavy document planners must
      // eventually get a large enough gap, while their live predecessors'
      // producers and resumptions remain free to run and release resources.
      const draining = new Set();
      for (let i = 0; i < this.queue.length;) {
        if (this.cpu === this.workers && !this.zeroCpuQueued) {
          this.observeCpuWait();
          break;
        }
        const entry = this.queue[i],
          task = entry.task;
        const group = this.groups.get(task.group);
        const admissionKey =
          !entry.resume &&
          task.memoryAdmissionClass !== undefined &&
          !(task.memoryAdmissionClass === "document" && this.documentBackfillHolders.size)
            ? entry.tier + "\0" + task.memoryAdmissionClass
            : null;
        const previouslyDraining = admissionKey !== null && draining.has(admissionKey);
        const external = this.externalResources();
        const cpuBlocked = this.cpu + external.cpu + task.cpu > this.workers;
        const groupBlocked = group && group.active >= group.limit;
        const baseMemoryBlocked =
          !entry.resume &&
          !task.memoryOwner &&
          this.memory + external.memoryBytes + task.memoryBytes + task.memoryHeadroom > this.memoryBytes;
        let quoted = false;
        let quote;
        try {
          if (
            !entry.resume &&
            task.admission &&
            !cpuBlocked &&
            !groupBlocked &&
            !previouslyDraining &&
            !baseMemoryBlocked
          ) {
            quoted = true;
            quote = task.admission.quote();
            if (
              quote &&
              (!Number.isSafeInteger(quote.extraMemoryBytes) ||
                quote.extraMemoryBytes < 0 ||
                typeof quote.commit !== "function")
            )
              throw Error("invalid task admission quote: " + task.id);
          }
        } catch (error) {
          this.queue.splice(i, 1);
          if (task.cpu === 0) this.zeroCpuQueued--;
          this.errors.push({ order: task.order, sequence: task.sequence, error });
          task.completion.reject(error);
          if (task.failFast || !this.collectErrors) this.stop(error);
          continue;
        }
        const slotBlocked = quoted && !quote;
        const requiredBytes = entry.resume
          ? 0
          : task.memoryBytes + task.memoryHeadroom + (quote?.extraMemoryBytes ?? 0);
        // A capability-bound CPU child uses only its parent's charged memory.
        // Existing-memory work can finish even during an observed idle overage.
        const shortage = task.memoryOwner
          ? 0
          : this.memory + external.memoryBytes + requiredBytes - this.memoryBytes;
        // A resumed callback already owns its memory. An observed idle
        // overdraft blocks new allocations, not the existing work/cleanup
        // which can release them; CPU and group admission still apply.
        const memoryBlocked = !entry.resume && shortage > 0;
        if (admissionKey !== null && memoryBlocked) draining.add(admissionKey);
        const drainingClass = admissionKey !== null && draining.has(admissionKey);
        if (groupBlocked || cpuBlocked || slotBlocked || memoryBlocked || drainingClass) {
          // Reclaim only when this candidate could otherwise run. The pool
          // must prove that its minimal idle victim set covers the full gap;
          // a leaf's quoted hot slot is excluded, preserving its zero-B quote.
          if (
            memoryBlocked &&
            !entry.resume &&
            !cpuBlocked &&
            !groupBlocked &&
            !slotBlocked &&
            !previouslyDraining &&
            !this.reclaiming &&
            (this.reclaimMemory || this.expandMemory)
          ) {
            const retirement = this.requestMemoryExpansion(task, shortage)
              ? null
              : this.reclaimMemory?.({
                  requiredBytes: shortage,
                  quote,
                  admission: task.admission,
                  isPending: () => !this.failure && this.queue.includes(entry),
                });
            if (retirement) {
              const reclaiming = Promise.resolve(retirement)
                .catch((error) => {
                  this.errors.push({ order: task.order, sequence: task.sequence, error });
                  this.stop(error);
                })
                .finally(() => {
                  if (this.reclaiming === reclaiming) this.reclaiming = null;
                  this.pump();
                });
              this.reclaiming = reclaiming;
            } else {
              // A base-memory shortage can defer slot quoting above. A busy
              // producer slot cannot be fixed by growing memory. Quotes remain
              // uncommitted and are obtained again on the next scheduler pump.
              const expansionQuote = quote ?? task.admission?.quote();
              if (!task.admission || expansionQuote)
                this.requestMemoryExpansion(
                  task,
                  shortage + (quote ? 0 : (expansionQuote?.extraMemoryBytes ?? 0)),
                );
            }
          }
          const reason =
            group && group.active >= group.limit
              ? "等待任务组名额"
              : cpuBlocked
                ? "等待 CPU 配额"
                : "等待内存配额";
          if (task.observedWait !== reason) {
            task.observedWait = reason;
            try {
              this.progress?.event({ type: "admission-wait", id: task.id, reason });
            } catch {
              /* Observation only. */
            }
          }
          i++;
          continue;
        }
        // Synchronous claim precedes accounting, events and execute microtasks.
        // The next candidate observes the slot as claimed, never idle.
        if (quote) {
          try {
            task.claim = quote.commit();
          } catch (error) {
            this.queue.splice(i, 1);
            if (task.cpu === 0) this.zeroCpuQueued--;
            this.errors.push({ order: task.order, sequence: task.sequence, error });
            task.completion.reject(error);
            if (task.failFast || !this.collectErrors) this.stop(error);
            continue;
          }
          task.extraMemoryBytes = quote.extraMemoryBytes;
          task.memoryBytes += quote.extraMemoryBytes;
        }
        task.observedWait = undefined;
        this.queue.splice(i, 1);
        if (task.cpu === 0) this.zeroCpuQueued--;
        this.cpu += task.cpu;
        task.held = true;
        if (group) group.active++;
        if (!entry.resume) this.memory += task.memoryBytes;
        this.peakCpu = Math.max(this.cpu, this.peakCpu);
        this.peakMemory = Math.max(this.memory, this.peakMemory);
        if (!entry.resume) {
          // Register cleanup before a fallible observer sees reserved resources.
          this.start(task);
          try {
            this.event(task, "admitted");
          } catch (error) {
            task.admissionError = error;
            throw error;
          }
        } else {
          try {
            this.event(task, "resumed");
          } catch (error) {
            entry.reject(error);
            throw error;
          }
          entry.resolve();
        }
      }
    } finally {
      this.scheduleNs += process.hrtime.bigint() - schedulingStarted;
      this.pumping = false;
    }
  }
  finishCpuChild(task) {
    if (!task.memoryOwner) return;
    task.memoryOwner.cpuChildren.delete(task);
    task.cpuFinished.resolve();
  }
  async closeCpuChildren(task, primaryFailure) {
    task.cpuChildrenClosed = true;
    if (!task.cpuChildren.size) return;
    const children = [...task.cpuChildren];
    const failure = primaryFailure ?? new DOMException("CPU child owner finished", "AbortError");
    // A returned owner cannot leave an unadmitted grant behind. Already
    // executing children retain CPU and parent memory until their real join.
    for (const child of children)
      if (!child.started) {
        child.cpuCanceled = failure;
        for (let index = this.queue.length - 1; index >= 0; index--)
          if (this.queue[index].task === child) this.queue.splice(index, 1);
        child.completion.reject(failure);
      }
    const outcomes = await Promise.allSettled(children.map((child) => child.completion.promise));
    await Promise.all(children.map((child) => child.cpuFinished.promise));
    if (!primaryFailure) {
      const failed = outcomes.find((outcome) => outcome.status === "rejected");
      if (failed) throw failed.reason;
      if (this.failure) throw this.failure;
    }
  }
  start(task) {
    task.started = true;
    task.active = true;
    let waiting = false;
    const context = {
      runCpu: ({ id, priority = 0, tier = 0, order = 0 }, execute) => {
        if (!task.active || !task.held || waiting || task.cpuChildrenClosed || task.memoryOwner)
          throw Error("CPU child requires its live parent lease");
        const child = this.#run({ id, cpu: 1, memoryBytes: 0, priority, tier, order }, execute, task);
        // Public completion includes the child's final scheduler/claim cleanup,
        // so a caller's finite pool join also closes the parent's child set.
        return child.completion.promise.then(
          (value) => child.cpuFinished.promise.then(() => value),
          (error) =>
            child.cpuFinished.promise.then(() => {
              throw error;
            }),
        );
      },
      admission: task.claim,
      event: (type, extra) => this.event(task, type, extra),
      retainMemory: (bytes, owner) => {
        if (
          task.cpuChildren.size ||
          !task.active ||
          !task.held ||
          waiting ||
          !Number.isSafeInteger(bytes) ||
          bytes < 1 ||
          bytes > task.extraMemoryBytes ||
          bytes >= task.memoryBytes
        )
          throw Error("invalid retained owner transfer: " + task.id);
        const retained = owner === undefined ? null : this.retainedMemoryOwners.get(owner);
        if (owner !== undefined && (!retained || retained.released))
          throw Error("invalid retained memory owner: " + task.id);
        if (retained && !Number.isSafeInteger(retained.bytes + bytes))
          throw Error("retained memory owner overflow: " + task.id);
        task.extraMemoryBytes -= bytes;
        task.memoryBytes -= bytes;
        this.retainedMemoryBytes += bytes;
        if (retained) {
          // Refill from this admission's charged extra, without changing the
          // graph total or leaving an unowned worker between lease transfers.
          retained.bytes += bytes;
          return owner;
        }
        return createRetainedMemoryOwner(this, bytes);
      },
      reconcileRetainedMemory: (owner, slot, minimumWorkingBytes = 1) => {
        const retained = this.retainedMemoryOwners.get(owner);
        const observed = sampledArtifactWorkerBytes(slot);
        if (
          !task.active ||
          !task.held ||
          waiting ||
          !retained ||
          retained.released ||
          slot?.base !== owner ||
          slot.claim !== task.claim ||
          !slot.pending ||
          slot.dead ||
          slot.closing ||
          slot.exited ||
          slot.removed ||
          slot.retainsNativeService ||
          !Number.isSafeInteger(minimumWorkingBytes) ||
          minimumWorkingBytes < 1 ||
          !Number.isSafeInteger(observed) ||
          observed < 1
        )
          throw Error("invalid completed leaf memory observation: " + task.id);
        const delta = observed - retained.bytes;
        // Keep the coordinator's received result covered until task cleanup.
        // Charge a newly observed excess even while joining: it is existing
        // memory, not permission to allocate or admit another task.
        const available = Math.max(0, task.memoryBytes - minimumWorkingBytes);
        const transfer = Math.min(Math.max(0, delta), available);
        const adjustment = delta > 0 ? delta - transfer : delta;
        if (
          !Number.isSafeInteger(this.memory + adjustment) ||
          !Number.isSafeInteger(this.retainedMemoryBytes + delta)
        )
          throw Error("completed leaf memory observation overflow");
        const retire = adjustment > 0 || minimumWorkingBytes > task.memoryBytes;
        task.memoryBytes -= transfer;
        retained.bytes += delta;
        this.retainedMemoryBytes += delta;
        this.memory += adjustment;
        this.peakMemory = Math.max(this.peakMemory, this.memory);
        if (adjustment < 0) this.pump();
        return { delta, retire };
      },
      // A finite, independent planner tail retains its complete memory charge.
      // Smaller documents can use the remaining gap while that owner finishes;
      // ordinary large-document draining resumes when the last holder settles.
      allowDocumentBackfill: () => {
        if (this.failure) throw this.failure;
        if (!task.active || !task.held || waiting)
          throw Error("document backfill requires a live phase owner: " + task.id);
        if (this.documentBackfillHolders.has(task)) return;
        this.documentBackfillHolders.add(task);
        this.event(task, "document-backfill-enabled", {
          retainedBytes: task.memoryBytes,
          holders: this.documentBackfillHolders.size,
        });
        this.pump();
      },
      resizeCpu: async (cpu) => {
        if (
          !Number.isSafeInteger(cpu) ||
          cpu < 1 ||
          cpu > this.workers ||
          (task.memoryOwner && cpu !== 1) ||
          waiting ||
          !task.held
        )
          throw Error("invalid CPU phase transition: " + task.id);
        if (this.failure) throw this.failure;
        if (cpu === task.cpu) return;
        const previousCpu = task.cpu;
        if (cpu < previousCpu) {
          this.cpu -= previousCpu - cpu;
          task.cpu = cpu;
          this.event(task, "cpu-resized", { previousCpu, requestedCpu: cpu });
          this.pump();
          return;
        }
        // An increase starts from the coordinating isolate after all previous
        // children have drained. Its suspended isolate can safely release CPU.
        // Growing while children are active could deadlock two partial leases.
        if (previousCpu !== 1 || task.cpuChildren.size)
          throw Error("CPU growth requires drained children: " + task.id);
        await context.wait(() => {
          task.cpu = cpu;
        });
        this.event(task, "cpu-resized", { previousCpu, requestedCpu: cpu });
      },
      releaseMemory: (retainedBytes) => {
        if (
          task.cpuChildren.size ||
          !Number.isSafeInteger(retainedBytes) ||
          retainedBytes < 1 ||
          retainedBytes > task.memoryBytes
        )
          throw Error("invalid retained-memory transition: " + task.id);
        const released = task.memoryBytes - retainedBytes;
        task.memoryBytes = retainedBytes;
        this.memory -= released;
        this.event(task, "memory-released", { releasedBytes: released, retainedBytes });
        this.pump();
      },
      wait: async (start) => {
        if (waiting || !task.held) throw Error("overlapping task suspension: " + task.id);
        waiting = true;
        this.cpu -= task.cpu;
        task.held = false;
        if (task.group) this.groups.get(task.group).active--;
        this.event(task, "waiting");
        this.pump();
        let value, error;
        try {
          value = await start();
        } catch (caught) {
          error = caught;
        }
        if (this.failure) {
          waiting = false;
          throw error ?? this.failure;
        }
        await new Promise((resolve, reject) => {
          this.enqueue({ task, resume: true, resolve, reject });
          this.event(task, "resume-ready");
          this.pump();
        });
        waiting = false;
        if (error) throw error;
        return value;
      },
    };
    const running = Promise.resolve()
      .then(() => {
        if (task.admissionError) throw task.admissionError;
        if (this.failure) throw this.failure;
        return task.execute(context);
      })
      .then(
        async (value) => {
          await this.closeCpuChildren(task);
          return value;
        },
        async (error) => {
          await this.closeCpuChildren(task, error);
          throw error;
        },
      )
      .then(
        (value) => {
          task.completion.resolve(value);
          this.event(task, "completed");
        },
        (error) => {
          this.errors.push({ order: task.order, sequence: task.sequence, error });
          task.completion.reject(error);
          this.event(task, "failed", { message: error.message });
          if (task.failFast || !this.collectErrors) this.stop(error);
        },
      )
      .finally(async () => {
        try {
          if (task.claim) await task.claim.release();
        } catch (error) {
          this.errors.push({ order: task.order, sequence: task.sequence, error });
          this.stop(error);
        }
        task.active = false;
        const backfilled = this.documentBackfillHolders.delete(task);
        if (task.held) {
          this.cpu -= task.cpu;
          if (task.group) this.groups.get(task.group).active--;
        }
        task.held = false;
        this.memory -= task.memoryBytes;
        this.running.delete(running);
        this.finishCpuChild(task);
        if (backfilled)
          this.event(task, "document-backfill-ended", {
            holders: this.documentBackfillHolders.size,
          });
        this.pump();
      });
    this.running.add(running);
  }
  stop(error) {
    if (this.failure) return;
    this.failure = error;
    this.clearMemoryRetry();
    this.memoryExpansionAbort.abort(error);
    for (const task of this.pending)
      if (!task.held && !this.queue.some((entry) => entry.task === task)) task.completion.reject(error);
    this.zeroCpuQueued = 0;
    for (const entry of this.queue.splice(0)) {
      try {
        this.event(entry.task, "cancelled");
      } catch {
        /* A failed observer must not prevent cancellation and drain. */
      }
      if (entry.resume) entry.reject(error);
      else entry.task.completion.reject(error);
    }
  }
  async drain({ reportFailures = true } = {}) {
    // Active callbacks own their writes; never discard them on cancellation.
    while (this.running.size || this.pending.size || this.reclaiming || this.memoryExpansion)
      await Promise.allSettled([
        ...this.running,
        ...[...this.pending].map((task) => task.completion.promise),
        ...(this.reclaiming ? [this.reclaiming] : []),
        ...(this.memoryExpansion ? [this.memoryExpansion] : []),
      ]);
    if (reportFailures && (this.failure || (this.collectErrors && this.errors.length))) {
      this.errors.sort((a, b) => a.order - b.order || a.sequence - b.sequence);
      if (this.collectErrors && this.errors.length)
        throw new AggregateError(
          this.errors.map((item) => item.error),
          this.errors.map((item) => item.error.message).join("\n"),
        );
      throw this.errors[0]?.error ?? this.failure;
    }
  }
  close() {
    this.closed = true;
    this.clearMemoryRetry();
    this.memoryExpansionAbort.abort(Error("task graph is closed"));
    try {
      this.progress.close();
    } catch {
      /* Observation only. */
    }
    this.signal?.removeEventListener("abort", this.abort);
  }
}
