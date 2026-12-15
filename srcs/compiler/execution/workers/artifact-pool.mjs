import {
  createWorkerObservation,
  withWorkerObservation,
  workerObservationFinal,
} from "../../../platform/worker-observation.mjs";
import { task, progressEnabled } from "../../../platform/task-progress.mjs";
import {
  serializeError,
  deserializeError,
  withDiagnosticContext,
  finishWithCleanup,
} from "../diagnostics.mjs";
import { MessageChannel, Worker, parentPort, workerData } from "node:worker_threads";
import { getHeapStatistics } from "node:v8";
import {
  artifactResidentBytes,
  artifactReservedBytes,
  artifactActivationBytes,
  artifactHostBytes,
  orderedArtifactSlots,
  sampleArtifactWorker,
} from "./artifact-memory-ledger.mjs";
import { artifactTaskEnvironment, applyArtifactTaskEnvironment } from "./artifact-task-environment.mjs";
import {
  currentNavigationRecoveryReference,
  installNavigationRecoveryReference,
} from "../../navigation/recovery/navigation-recovery.mjs";

/** Each invocation gets a fresh port and lease owner. Late messages can never
 * satisfy a later task, even when the underlying worker is reused. */
export function executeArtifactTask(worker, data, coordinator, resourcePort) {
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    const observation =
      data.task?.sourcePath && progressEnabled()
        ? task("文档：" + data.task.sourcePath, {
            object: data.task.sourcePath,
            kind: "document",
            capability: "aggregate",
            action: "处理文档",
          })
        : null;
    observation?.update({ detail: data.frontOnly ? "准备前端与语义单元" : "worker 正在处理文档" });
    const progressChannel = createWorkerObservation(observation?.id);
    const owner = {};
    let settled = false,
      closeGrace;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      observation?.end(error ? "failed" : "success");
      progressChannel?.close();
      clearTimeout(closeGrace);
      worker.off("error", onError);
      worker.off("exit", onExit);
      port1.close();
      if (error) {
        coordinator.failOwner(owner, error);
        reject(error);
      } else resolve(value);
    };
    const onError = (error) => finish(error);
    const onExit = (code) => finish(Error(`artifact worker exited ${code} without completing its task`));
    worker.once("error", onError);
    worker.once("exit", onExit);
    port1.on("message", (message) => {
      if (settled) return;
      if (message.type === "artifact-acquire") {
        void coordinator.acquire(message.key, owner).then(
          (lease) => {
            if (!settled) port1.postMessage({ id: message.id, ...lease });
          },
          (error) => {
            if (!settled) port1.postMessage({ id: message.id, error: serializeError(error) });
          },
        );
      } else if (message.type === "artifact-complete") {
        try {
          coordinator.complete(message.key, owner, message.digest);
        } catch (error) {
          finish(error);
        }
      } else if (message.type === "result") {
        progressChannel?.final(message.observationFinal);
        if (message.error) finish(deserializeError(message.error));
        else if (coordinator.owners.has(owner)) finish(Error("worker result has unfinished artifact leases"));
        else finish(null, message.value);
      } else finish(Error("unknown artifact worker message"));
    });
    port1.once("messageerror", onError);
    // A dying worker closes this port before its "error"/"exit" event (e.g.
    // ERR_WORKER_OUT_OF_MEMORY) is delivered; give the real cause a chance.
    // Our own finish() closes the port too; only an unsettled close may arm the
    // grace timer, or every completed task would hold the event loop open.
    port1.once("close", () => {
      if (settled) return;
      closeGrace = setTimeout(() => {
        if (!settled) finish(Error("artifact worker closed its task port without a result"));
      }, 5000);
    });
    try {
      const admitted =
        !data.force &&
        !data.incrementalSyntax &&
        !data.frontHandoff &&
        !data.task?.sourceEdit &&
        !data.task?.edit
          ? coordinator.admittedSyntax?.take(data.task, data.syntaxKey)
          : null;
      worker.postMessage(
        {
          type: "run",
          data,
          port: port2,
          resourcePort,
          observation: progressChannel?.data,
          commandEnvironment: artifactTaskEnvironment(),
          navigationRecoveryReference: currentNavigationRecoveryReference(),
          admittedSyntax: admitted,
        },
        [
          port2,
          ...(progressChannel ? [progressChannel.transfer] : []),
          ...(resourcePort ? [resourcePort] : []),
          ...(admitted ? [admitted.buffer] : []),
        ],
      );
    } catch (error) {
      port2.close();
      finish(error);
    }
  });
}

/** Idle worker measurements and active task estimates share one ledger.
 * Estimates are not a claim of a hard RSS bound. Idle workers are evicted as needed;
 * all active tasks and non-retained workers are joined before staging cleanup.
 * An optional cross-generation cache keeps idle modules only; callers must
 * charge its reservations against subsequent indexing/compression budgets. */
export async function runArtifactPool(
  url,
  tasks,
  plan,
  shared,
  coordinator,
  { signal, reuse, onResult, expandMemory } = {},
) {
  signal?.throwIfAborted();
  if (!Number.isInteger(plan.workers) || plan.workers < 1 || !(plan.memoryBytes > 0))
    throw Error("invalid artifact pool resource plan");
  for (const task of tasks)
    if (
      task.preferredInput !== undefined &&
      (typeof task.preferredInput !== "string" || !/^[a-f0-9]{64}$/u.test(task.preferredInput))
    )
      throw Error("invalid task input affinity");
  const weights = tasks.map((task) => Math.max(1, task.memoryBytes ?? 1));
  const cpuSlots = tasks.map((task) => task.cpuSlots ?? 1);
  if (cpuSlots.some((slots) => !Number.isSafeInteger(slots) || slots < 1 || slots > plan.workers))
    throw Error("task CPU estimate exceeds artifact pool budget");
  if (weights.some((weight) => !Number.isFinite(weight) || (!expandMemory && weight > plan.memoryBytes)))
    throw Error("task memory estimate exceeds artifact pool budget");
  const slots = reuse ? await reuse.cache.borrow(url, reuse.key, plan) : new Set(),
    active = new Set(),
    pending = new Set(tasks.keys()),
    results = new Array(tasks.length);
  // Admission charges each task's estimate against the pool budget, so its
  // worker must actually be allowed that much heap. V8's default ceiling
  // (about 4 GiB) sits below the estimate of the largest chapters, which then
  // die with ERR_WORKER_OUT_OF_MEMORY once a retained worker also holds state.
  const heapLimitMb = Math.ceil(
    weights.reduce((max, weight) => Math.max(max, weight), getHeapStatistics().heap_size_limit) / 2 ** 20,
  );
  const counters = { workersStarted: 0, workerTasksReused: 0, workersRetired: 0, peakReservedBytes: 0 };
  if (reuse) counters.workersBorrowed = slots.size;
  if (tasks.some((task) => task.preferredInput !== undefined)) {
    counters.inputAffinityHits = 0;
    counters.inputAffinityMisses = 0;
  }
  let baseBytes = artifactHostBytes(slots);
  let reserved = [...slots].reduce((sum, slot) => sum + artifactReservedBytes(slot), 0),
    activeCpu = 0,
    failure,
    completed = false;
  for (const slot of slots)
    slot.onFailure = (error) => {
      failure ??= error;
    };
  counters.peakReservedBytes = baseBytes + reserved;
  counters.workerHostBaseBytes = baseBytes;
  counters.workerIdleSamples = 0;
  counters.workerIdleSampleFailures = 0;
  const retire = (slot) => {
    // Do not release its reservation until the worker has actually exited.
    if (slot.retirement) return slot.retirement;
    const charge = artifactReservedBytes(slot);
    slot.retiring = true;
    slot.retirement = (async () => {
      await slot.worker.terminate();
      slots.delete(slot);
      reserved -= charge;
      counters.workersRetired++;
    })();
    return slot.retirement;
  };
  const abort = () => {
    failure ??= signal.reason ?? new DOMException("artifact pool aborted", "AbortError");
    // Worker exit rejects active task ports and their artifact leases. Drain in
    // finally before staging cleanup; abort must not leave background writers.
    for (const slot of slots) void retire(slot).catch((error) => (failure ??= error));
  };
  signal?.addEventListener("abort", abort, { once: true });
  const remainingInputs = new Map();
  for (const task of tasks)
    if (task.preferredInput)
      remainingInputs.set(task.preferredInput, (remainingInputs.get(task.preferredInput) ?? 0) + 1);
  const taskFailures = [];
  try {
    signal?.throwIfAborted();
    while (pending.size && !failure) {
      // Retirable idle state is not a head-of-line barrier. Select the first
      // task whose CPU and cold peak fit beside live reservations; the exact
      // selected-slot R/A ledger below still owns all actual admission.
      const busyBytes = [...slots].reduce(
        (sum, slot) => sum + (slot.busy || slot.retiring ? artifactReservedBytes(slot) : 0),
        0,
      );
      let index;
      for (const candidate of pending)
        if (
          activeCpu + cpuSlots[candidate] <= plan.workers &&
          baseBytes + busyBytes + weights[candidate] <= plan.memoryBytes
        ) {
          index = candidate;
          break;
        }
      if (index === undefined) {
        if (active.size) {
          await Promise.race(active);
          continue;
        }
        // NAV and shared assets can change coordinator residency after the
        // caller's quote. Re-measure before requesting the exact cold deficit.
        baseBytes = artifactHostBytes(slots);
        let minimum = Infinity;
        for (const candidate of pending) minimum = Math.min(minimum, baseBytes + weights[candidate]);
        if (minimum > plan.memoryBytes) {
          const memoryBytes = await expandMemory?.(minimum);
          if (!Number.isSafeInteger(memoryBytes) || memoryBytes < minimum)
            throw Error(`artifact pool needs ${minimum} bytes; granted ${plan.memoryBytes} bytes`);
          plan = { ...plan, memoryBytes };
        }
        continue;
      }
      const weight = weights[index];
      const idle = [...slots].filter((slot) => !slot.busy && !slot.retiring && !slot.dead);
      const task = tasks[index],
        preferred = task.preferredInput;
      const preferredInputs = remainingInputs;
      const leastUseful = orderedArtifactSlots(idle, preferredInputs).reverse();
      let slot =
        (preferred && idle.find((slot) => slot.retainedInputs?.has(preferred))) ||
        leastUseful.sort(
          (a, b) =>
            artifactActivationBytes(a, task) -
            artifactResidentBytes(a) -
            (artifactActivationBytes(b, task) - artifactResidentBytes(b)),
        )[0];
      // A useful idle owner need not be overwritten to serve another document.
      // Start a disjoint slot when CPU/memory permit; otherwise reuse the least
      // useful owner. This preserves a lone warm Meta page across small edits.
      if (
        slot &&
        !slot.retainedInputs?.has(preferred) &&
        slot.retainedInputs?.size &&
        slots.size < plan.workers &&
        baseBytes + reserved + weight <= plan.memoryBytes
      )
        slot = undefined;
      // Heap capacity is a capability, not retained memory. Only the selected
      // task can require replacing this slot; unrelated small owners survive.
      if (slot && slot.heapLimitMb < Math.ceil(weight / 2 ** 20)) {
        await retire(slot);
        slot = undefined;
      }
      let activation = artifactActivationBytes(slot, task);
      for (const unused of orderedArtifactSlots(
        idle.filter((item) => item !== slot && !item.retiring),
        preferredInputs,
      ).reverse()) {
        if (baseBytes + reserved - artifactResidentBytes(slot) + activation <= plan.memoryBytes) break;
        await retire(unused);
      }
      if (baseBytes + reserved - artifactResidentBytes(slot) + activation > plan.memoryBytes && slot) {
        // A measured owner can exceed the available peak headroom even when
        // its input matches. Await exit before replacing it with a cold slot.
        await retire(slot);
        slot = undefined;
        activation = artifactActivationBytes(undefined, task);
      }
      if (
        baseBytes + reserved - artifactResidentBytes(slot) + activation > plan.memoryBytes ||
        (!slot && slots.size >= plan.workers)
      ) {
        if (!active.size)
          throw Error(
            `artifact pool could not admit task ${index}; CPU ${slots.size}/${plan.workers}, memory ${baseBytes + reserved - artifactResidentBytes(slot) + activation}/${plan.memoryBytes} bytes`,
          );
        await Promise.race(active);
        continue;
      }
      if (failure) break;
      if (!slot) {
        const worker = new Worker(url, {
          workerData: { pooled: true },
          resourceLimits: { maxOldGenerationSizeMb: heapLimitMb },
        });
        slot = {
          worker,
          residentBytes: 0,
          activeBytes: 0,
          peakBytes: 0,
          busy: false,
          uses: 0,
          dead: null,
          heapLimitMb,
        };
        const current = slot;
        current.onFailure = (error) => {
          failure ??= error;
        };
        worker.on("error", (error) => {
          current.dead = error;
          if (!current.retiring) current.onFailure?.(error);
        });
        worker.on("exit", (code) => {
          current.dead ??= Error(`artifact worker exited ${code}`);
          if (!current.retiring) current.onFailure?.(current.dead);
        });
        slots.add(slot);
        counters.workersStarted++;
      }
      reserved += activation - artifactResidentBytes(slot);
      slot.activeBytes = activation;
      slot.peakBytes = Math.max(slot.peakBytes ?? 0, weight);
      if (slot.dead) throw slot.dead;
      if (tasks[index].preferredInput)
        counters[
          slot.retainedInputs?.has(tasks[index].preferredInput) ? "inputAffinityHits" : "inputAffinityMisses"
        ]++;
      counters.peakReservedBytes = Math.max(counters.peakReservedBytes, baseBytes + reserved);
      if (slot.uses++) counters.workerTasksReused++;
      slot.busy = true;
      pending.delete(index);
      const current = slot,
        taskStarted = performance.now();
      if (preferred) {
        const count = remainingInputs.get(preferred) - 1;
        if (count) remainingInputs.set(preferred, count);
        else remainingInputs.delete(preferred);
      }
      activeCpu += cpuSlots[index];
      current.onFailure = (error) => {
        failure ??= withDiagnosticContext(error, {
          stage: "render",
          collection: tasks[index].collection,
          file: tasks[index].sourcePath,
        });
      };
      const running = executeArtifactTask(
        slot.worker,
        {
          ...shared,
          ...(shared.resourcePlan ? { resourcePlan: { ...shared.resourcePlan, memoryBytes: weight } } : {}),
          task: tasks[index],
        },
        coordinator,
      )
        .then(async (result) => {
          // Worker-owned hints are ephemeral and bounded, never cache proofs.
          // A missing report clears old hints rather than claiming stale ownership.
          const retained = result?.retainedInputs ?? [];
          if (
            !Array.isArray(retained) ||
            retained.length > 64 ||
            retained.some((key) => typeof key !== "string" || !/^[a-f0-9]{64}$/u.test(key))
          )
            throw Error("invalid retained worker input report");
          current.retainedInputs = new Set(retained);
          current.lastInput = tasks[index].preferredInput;
          current.lastUsedAt = Date.now();
          current.savedWorkMs = performance.now() - taskStarted;
          results[index] = result;
          // Synchronous hooks release DAG nodes immediately. Async producer
          // handoffs retain this admission until their bounded queue accepts it.
          await onResult?.(index, result);
        })
        .catch((error) => {
          taskFailures.push(
            withDiagnosticContext(error, {
              stage: "render",
              collection: tasks[index].collection,
              file: tasks[index].sourcePath,
              document: tasks[index].id,
            }),
          );
        })
        .finally(async () => {
          if (!current.retiring) {
            const charged = artifactReservedBytes(current);
            // The result port has completed. Sample the isolate after yielding,
            // without a heap snapshot or forced GC; garbage remains charged.
            await new Promise((resolve) => setImmediate(resolve));
            const sampled = await sampleArtifactWorker(current);
            if (!current.retiring) {
              if (sampled) counters.workerIdleSamples++;
              else {
                counters.workerIdleSampleFailures++;
                current.residentBytes = Math.max(artifactResidentBytes(current), current.activeBytes);
              }
              current.busy = false;
              current.activeBytes = 0;
              reserved += artifactResidentBytes(current) - charged;
              counters.peakReservedBytes = Math.max(counters.peakReservedBytes, baseBytes + reserved);
            }
          }
          if (current.retirement) await current.retirement;
          current.busy = false;
          activeCpu -= cpuSlots[index];
          active.delete(running);
        });
      active.add(running);
    }
    await Promise.all(active);
    if (failure) throw failure;
    if (taskFailures.length === 1) throw taskFailures[0];
    if (taskFailures.length)
      throw new AggregateError(taskFailures, taskFailures.map((error) => error.message).join("\n"));
    completed = true;
    return { results, counters };
  } finally {
    signal?.removeEventListener("abort", abort);
    // On unexpected scheduler failure, terminate active workers; their exit
    // rejects every outstanding lease and wakes dependent tasks.
    const retained = completed && !signal?.aborted && reuse ? reuse.cache.keep(slots, plan) : new Set();
    await Promise.all([...slots].filter((slot) => !retained.has(slot)).map(retire));
    await Promise.all(active);
    if (reuse) {
      reuse.cache.release(retained, plan);
      counters.workersRetained = retained.size;
      counters.retainedWorkerBytes = reuse.cache.reservedBytes;
      counters.peakReservedBytes = Math.max(
        counters.peakReservedBytes,
        artifactHostBytes(retained) + reuse.cache.reservedBytes,
      );
    }
    signal?.throwIfAborted();
  }
}

/** One semantic handler serves both single-task tools and pooled builds. */
export async function serveArtifactTasks(handler) {
  const run = async (data, port, observation, recoveryReference, admittedSyntax) => {
    try {
      const value = await withWorkerObservation(observation, async () => {
        const release = installNavigationRecoveryReference(recoveryReference);
        let failure;
        try {
          return await handler(data, port, admittedSyntax);
        } catch (error) {
          failure = error;
          throw error;
        } finally {
          await finishWithCleanup(failure, [release]);
        }
      });
      port.postMessage({ type: "result", value, observationFinal: workerObservationFinal(observation) });
    } catch (error) {
      port.postMessage({
        type: "result",
        error: serializeError(error),
        observationFinal: workerObservationFinal(observation),
      });
    }
  };
  if (!workerData.pooled)
    return run(workerData, parentPort, undefined, workerData.navigationRecoveryReference);
  let busy = false;
  parentPort.on("message", async (message) => {
    if (message.type !== "run" || !message.port || busy) throw Error("invalid artifact task dispatch");
    busy = true;
    try {
      // Node workers inherit env only at creation; idle reuse otherwise keeps
      // a stale snapshot identity even though the current root has advanced.
      applyArtifactTaskEnvironment(message.commandEnvironment);
      if (message.resourcePort) {
        const { withTaskResources } = await import("../resources/task-resources.mjs");
        await withTaskResources(message.resourcePort, () =>
          run(
            { ...workerData, ...message.data },
            message.port,
            message.observation,
            message.navigationRecoveryReference,
            message.admittedSyntax,
          ),
        );
      } else
        await run(
          { ...workerData, ...message.data },
          message.port,
          message.observation,
          message.navigationRecoveryReference,
          message.admittedSyntax,
        );
    } finally {
      busy = false;
      message.port.close();
    }
  });
}
