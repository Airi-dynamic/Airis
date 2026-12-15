import { preparedSearchTransfers } from "../../../scripts/search/search-document.mjs";
import { createWorkerObservation } from "../../../platform/worker-observation.mjs";
import { outputManifestParts } from "../../output/output-manifest.mjs";
import { Worker } from "node:worker_threads";
import { serializeError, deserializeError } from "../../execution/diagnostics.mjs";
/** A collection owns its explicitly bounded nested posting/compression budget.
 * The parent graph reserves that entire budget only for the search task. */
export class SearchBuildPool {
  constructor(
    plan,
    { limit = 2, retainIdle = true, url = new URL("./search-build-worker.mjs", import.meta.url) } = {},
  ) {
    this.plan = plan;
    this.limit = limit;
    this.url = url;
    this.retainIdle = retainIdle;
    this.slots = new Set();
    this.next = 0;
  }
  run(
    input,
    { signal, recoverProjection, resolveVersions, resourcePlan = this.plan, changeCpu, onFailure } = {},
  ) {
    signal?.throwIfAborted();
    const planKey = JSON.stringify(resourcePlan);
    let slot = [...this.slots].find(
      (value) => !value.pending && !value.dead && !value.closing && value.planKey === planKey,
    );
    if (!slot) {
      if (this.slots.size >= this.limit) {
        const idle = [...this.slots].find((value) => !value.pending && !value.closing);
        if (!idle) throw Error("search budget admission exceeded");
        idle.closing = true;
        return idle.worker.terminate().then(() => {
          this.slots.delete(idle);
          return this.run(input, {
            signal,
            recoverProjection,
            resolveVersions,
            resourcePlan,
            changeCpu,
            onFailure,
          });
        });
      }
      const worker = new Worker(this.url, {
        workerData: { plan: resourcePlan },
        resourceLimits: { maxOldGenerationSizeMb: Math.floor(resourcePlan.memoryBytes / 2 ** 20) },
      });
      slot = { worker, planKey, pending: null, dead: false, closing: false };
      const fail = (error) => {
        if (slot.dead) return;
        slot.dead = true;
        slot.pending?.onFailure?.(error);
        slot.pending?.reject(error);
      };
      worker.on("error", fail);
      worker.on("exit", (code) => {
        if (!slot.closing) fail(Error("search worker exited " + code));
      });
      worker.on("messageerror", (error) => {
        void worker.terminate().then(() => fail(error));
      });
      worker.on("message", async (message) => {
        const pending = slot.pending;
        if (!pending || message.ticket !== pending.ticket) {
          await worker.terminate();
          fail(Error("search worker identity mismatch"));
          return;
        }
        if (message.type === "recover" || message.type === "lease" || message.type === "versions") {
          const operation = (async () => {
            let response;
            try {
              if (message.type === "lease") {
                if (
                  !pending.changeCpu ||
                  !Number.isSafeInteger(message.cpu) ||
                  message.cpu < 1 ||
                  message.cpu > pending.maxCpu
                )
                  throw Error("invalid search CPU lease");
                response = { value: await pending.changeCpu(message.cpu) };
              } else if (message.type === "versions") response = { value: await pending.resolveVersions() };
              else response = { value: await pending.recoverProjection(message.reference) };
            } catch (error) {
              response = { error: serializeError(error) };
            }
            if (!slot.dead)
              worker.postMessage({
                type: message.type + "-result",
                ticket: pending.ticket,
                request: message.request,
                ...response,
              });
          })();
          pending.recoveries.add(operation);
          operation.then(
            () => pending.recoveries.delete(operation),
            (error) => {
              pending.recoveries.delete(operation);
              fail(error);
            },
          );
        } else if (message.type === "result") {
          pending.observation?.final(message.observationFinal);
          if (message.error) pending.reject(deserializeError(message.error));
          else pending.resolve(message.value);
        } else {
          await worker.terminate();
          fail(Error("invalid search worker response"));
        }
      });
      this.slots.add(slot);
    }
    const progress = createWorkerObservation();
    const completion = Promise.withResolvers(),
      ticket = this.next++;
    const cancel = () =>
      slot.worker.postMessage({ type: "cancel", ticket, error: serializeError(signal.reason) });
    const recoveries = new Set();
    slot.pending = {
      ...completion,
      ticket,
      recoverProjection,
      resolveVersions,
      recoveries,
      changeCpu,
      onFailure,
      maxCpu: resourcePlan.workers + 1,
      observation: progress,
    };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      // Receipts contain lazy immutable manifest proxies. Only transfer the
      // search contract and its immutable leaves, never the whole receipt.
      const previous = input.previous;
      const wire = previous
        ? {
            ...input,
            previous: {
              searchAlgorithmKey: previous.searchAlgorithmKey,
              docs: Object.fromEntries(
                Object.entries(previous.docs ?? {}).map(([id, doc]) => [id, { search: doc.search }]),
              ),
              outputParts: outputManifestParts.get(previous.outputs) ?? [previous.outputs ?? {}],
            },
          }
        : input;
      slot.worker.postMessage(
        {
          type: "build",
          ticket,
          input: wire,
          manageCpu: Boolean(changeCpu),
          manageVersions: Boolean(resolveVersions),
          observation: progress?.data,
        },
        [
          ...(progress ? [progress.transfer] : []),
          ...(wire.preparedDocuments ?? []).flatMap((candidate) => preparedSearchTransfers(candidate.value)),
        ],
      );
      // ArrayBuffers have moved and the worker now owns its cloned records.
      // Keep binding descriptors but release the coordinator's record graph.
      for (const candidate of wire.preparedDocuments ?? []) candidate.value = null;
      wire.preparedDocuments = undefined;
    } catch (error) {
      completion.reject(error);
    }
    return completion.promise.finally(async () => {
      await Promise.allSettled([...recoveries]);
      progress?.close();
      signal?.removeEventListener("abort", cancel);
      slot.pending = null;
      if (!this.retainIdle) {
        slot.closing = true;
        await slot.worker.terminate();
        this.slots.delete(slot);
      }
    });
  }
  async close() {
    await Promise.all(
      [...this.slots].map(async (slot) => {
        if (slot.pending) throw Error("cannot close an undrained search worker");
        slot.closing = true;
        await slot.worker.terminate();
      }),
    );
    this.slots.clear();
  }
}
