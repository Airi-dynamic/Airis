import { appendFileSync } from "node:fs";
import { Worker, MessageChannel } from "node:worker_threads";
import { TaskGraph } from "../graph/task-graph.mjs";
import {
  taskGraphBudget,
  semanticStreamConsumerBaseBytes,
  semanticStreamProducerBytes,
} from "../graph/task-graph-budget.mjs";
import { reserveCodePaletteRule } from "../../../render/code/code-palette.mjs";
import { BorrowedReferenceBudget, ReferenceStream } from "../../source/verification/reference-stream.mjs";
import { GraphLeafPool } from "./graph-leaf-pool.mjs";
import { createLeafWorkingMemory } from "./graph-leaf-working-memory.mjs";
import { executeArtifactTask } from "./artifact-pool.mjs";
import { serializeError, withDiagnosticContext } from "../diagnostics.mjs";

/** Bound both region production and unfused page preparation in the same
 * window. Completed products keep their document owner's original lease;
 * ordered stream publication never holds a compute-window slot. */
async function runWindowedRegionBatch(
  tasks,
  shared,
  { workers, signal, spawn, onReady, onFused, onFailure, onFrontierQueued },
) {
  const limit = Math.max(1, workers * 2),
    complete = new Array(tasks.length),
    pending = new Set();
  const { semanticPrefixes, ...leafShared } = shared;
  const pipeline = shared.semanticIR && semanticPrefixes;
  const fuseSemanticPage = pipeline && /^[a-f0-9]{64}$/u.test(shared.analysisKey ?? "");
  const pages = [],
    palette = new Map(),
    legacyPalette = new Map(),
    failures = [];
  let next = 0,
    nextPage = 0,
    prefix = 0,
    failed = false,
    changed;
  let frontierPending = Math.min(workers, tasks.length);
  const queuedFrontier = () => {
    if (frontierPending && --frontierPending === 0) onFrontierQueued?.();
  };
  if (!frontierPending) onFrontierQueued?.();
  const fail = (error) => {
    if (!failures.includes(error)) failures.push(error);
    if (!failed) {
      failed = true;
      onFailure?.(error);
    }
    changed?.resolve();
  };
  const abort = () => fail(signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  const preparePage = (current, ordinal, entries) => pages.push({ current, ordinal, entries });
  const frontReady = (result, ordinal) => {
    complete[ordinal] = result;
    if (failed || !pipeline) return;
    for (const rules of [...pipeline[ordinal], ...(result.block.palette ?? [])])
      reserveCodePaletteRule(palette, rules);
    if (result.semanticPage) {
      onFused?.();
      onReady?.(result, ordinal);
    } else if (Array.isArray(result.block.palette)) {
      preparePage(
        result,
        ordinal,
        result.block.palette.map((rule) => [rule, palette.get(rule)]),
      );
    }
    // Earlier fronts have already been dispatched in ordinal order. Legacy
    // prefix preparation only queues ready inputs; it cannot occupy a window
    // slot while waiting for an undispatched or unfinished predecessor.
    while (prefix < tasks.length && complete[prefix]) {
      const current = complete[prefix],
        ordinal = prefix++;
      for (const rules of [...pipeline[ordinal], ...(current.block.palette ?? [])])
        reserveCodePaletteRule(legacyPalette, rules);
      if (!Array.isArray(current.block.palette) && !current.semanticPage)
        preparePage(current, ordinal, [...legacyPalette]);
    }
  };
  const launch = (input, accept, onQueued) => {
    let work;
    work = Promise.resolve()
      .then(() => {
        signal?.throwIfAborted();
        if (failed) throw failures[0];
        return spawn(input, onQueued);
      })
      .then(accept)
      .catch(fail)
      .finally(() => {
        pending.delete(work);
        changed?.resolve();
      });
    pending.add(work);
  };
  try {
    if (signal?.aborted) abort();
    for (;;) {
      while (!failed && pending.size < limit) {
        signal?.throwIfAborted();
        if (nextPage < pages.length) {
          const { current, ordinal, entries } = pages[nextPage];
          pages[nextPage++] = null;
          launch(
            {
              kind: "semantic-page",
              ordinal,
              analysisKey: shared.analysisKey,
              force: shared.force,
              cacheRoot: shared.cacheRoot,
              block: current.block,
              palette: entries,
            },
            (value) => {
              current.semanticPage = value;
              if (!failed) onReady?.(current, ordinal);
            },
          );
        } else if (next < tasks.length) {
          const ordinal = next++,
            input = tasks[ordinal];
          launch(
            {
              ...leafShared,
              ...input,
              ...(fuseSemanticPage && input.kind === undefined
                ? { prepareSemanticPage: true, semanticPageForce: shared.force }
                : {}),
            },
            (result) => frontReady(result, ordinal),
            ordinal < workers ? queuedFrontier : undefined,
          );
        } else break;
      }
      if (failed || !pending.size) break;
      changed = Promise.withResolvers();
      await changed.promise;
      changed = undefined;
    }
  } catch (error) {
    fail(error);
  } finally {
    await Promise.allSettled([...pending]);
    signal?.removeEventListener("abort", abort);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, failures[0].message);
  return complete;
}

export function createBuildTaskGraph(
  plan,
  {
    signal,
    onEvent,
    minimumDocumentBytes = 0,
    executionPasses,
    expandMemory,
    maximumMemoryBytes = plan.memoryBytes,
    externalResources,
    onResourcesChanged,
  } = {},
) {
  if (!onEvent && process.env.AIRI_COMPILER_TIMELINE)
    onEvent = (event) => appendFileSync(process.env.AIRI_COMPILER_TIMELINE, JSON.stringify(event) + "\n");
  const budget = taskGraphBudget(plan, { minimumDocumentBytes, executionPasses });
  if (!budget)
    throw Object.assign(Error("task graph cannot fit the document and its producer"), {
      code: "TASK_GRAPH_CAPACITY",
      details: { minimumDocumentBytes, memoryBytes: plan.memoryBytes },
    });
  const { workers, coordinatorBytes, leafHeapBytes, resultBytes, documentHeadroom } = budget;
  // Keep the creation-time coordinator/external reservation fixed. The
  // callback exchanges whole host grants; only this wrapper converts between
  // that lease and the graph's capacity, without changing in-flight policy.
  const fixedMemoryBytes = plan.memoryBytes - budget.memoryBytes;
  let leaves;
  const graph = new TaskGraph({
    workers,
    memoryBytes: budget.memoryBytes,
    signal,
    collectErrors: true,
    onEvent,
    externalResources,
    onResourcesChanged,
    maximumMemoryBytes: maximumMemoryBytes - fixedMemoryBytes,
    ...(expandMemory
      ? {
          expandMemory: async (request) => {
            const granted = await expandMemory({
              ...request,
              memoryBytes: request.memoryBytes + fixedMemoryBytes,
              maximumMemoryBytes: request.maximumMemoryBytes + fixedMemoryBytes,
            });
            return granted == null ? null : granted - fixedMemoryBytes;
          },
        }
      : {}),
    reclaimMemory: ({ requiredBytes, quote, admission }) => {
      if (!leaves.idle.size && !leaves.retiring.size) return null;
      const selected = quote ?? admission?.quote();
      if (admission && !selected) return null;
      return leaves.retireIdle(requiredBytes + (quote ? 0 : (selected?.extraMemoryBytes ?? 0)), {
        exclude: selected?.owner,
      });
    },
  });
  leaves = new GraphLeafPool(workers, {
    baseBytes: budget.leafBaseBytes,
    onFailure: (error) => graph.stop(error),
  });

  return {
    graph,
    leaves,
    workers,
    coordinatorBytes,
    leafHeapBytes,
    leafBaseBytes: budget.leafBaseBytes,
    resultBytes,
    fixedMemoryBytes,
    referenceStreamEligible: budget.referenceStreamEligible,
    navigationMemoryBytes: budget.navigationMemoryBytes,
    documentHeadroom,
    referenceItems: { used: 0, peak: 0 },
    async close(error, { onTaskFailure } = {}) {
      if (error) graph.stop(error);
      try {
        try {
          await graph.drain({ reportFailures: !error || Boolean(onTaskFailure) });
        } catch (failure) {
          if (!onTaskFailure) throw failure;
          // The caller may already own this task failure. Keep it separate
          // from the resource shutdown below, whose failures always escape.
          await onTaskFailure(failure);
        }
      } finally {
        await leaves.close();
        graph.close();
      }
    },
  };
}

/** Migration adapter: document state retains a memory lease while block leaves
 * share CPU dynamically. Semantic planning/merge still live in the document
 * worker until the persistent block IR replaces this adapter. */
export function createGraphArtifactPool(
  url,
  plan,
  shared,
  coordinator,
  { signal, onResult, onSearchProjectionReady, onEvent, executor, minimumDocumentBytes = 0 } = {},
) {
  const owned = !executor;
  executor ??= createBuildTaskGraph(plan, {
    signal,
    onEvent,
    executionPasses: shared.executionPasses,
    minimumDocumentBytes,
  });
  const { graph, leaves, workers, coordinatorBytes, leafHeapBytes, resultBytes, documentHeadroom } = executor;
  const documentSlots = new Set();
  const borrowDocument = (task, fresh = false) => {
    let slot = !fresh && [...documentSlots].find((value) => !value.busy && !value.dead);
    if (!slot) {
      const worker = new Worker(url, {
        workerData: { pooled: true },
        resourceLimits: { maxOldGenerationSizeMb: 8192 },
      });
      slot = { worker, busy: false, dead: false };
      const current = slot;
      worker.on("error", () => {
        current.dead = true;
      });
      worker.on("exit", () => {
        current.dead = true;
      });
      documentSlots.add(slot);
      workersStarted++;
    }
    slot.busy = true;
    return slot;
  };
  let sequence = 0,
    workersStarted = 0,
    fusedSemanticPages = 0;
  const results = [];
  const completedLeaves = new WeakMap();
  const leafWorkingMemory = createLeafWorkingMemory();
  const remember = (promise) => {
    promise.then(
      (value) => completedLeaves.set(promise, { value }),
      (error) => completedLeaves.set(promise, { error }),
    );
    return promise;
  };
  // Each planner owns its complete model charge and leaves documentHeadroom
  // for a consumer/producer chain. Independent frontends may discover demand
  // together; child tiers run before new planners as soon as CPU is released.
  // Bound undiscovered frontiers too, including planners waiting on citations.
  const openingDocuments = new Set();
  const documentAdmission = {
    quote() {
      if (openingDocuments.size >= workers) return null;
      return {
        extraMemoryBytes: 0,
        commit() {
          if (openingDocuments.size >= workers) throw Error("document frontiers are occupied");
          const token = {};
          openingDocuments.add(token);
          const submit = () => {
            if (!openingDocuments.delete(token)) return;
            graph.pump();
          };
          return { submit, release: submit };
        },
      };
    },
  };
  const running = [];
  // This session is one finite document generation. Collection readiness may
  // differ by seconds, but that must not permanently promote every earlier
  // tiny planner over a later giant critical path. Unready documents still
  // have no task/lease; actual ready timestamps and child scheduling stay real.
  const documentAgingEpochNs = process.hrtime.bigint();
  let finished;
  const enqueue = (task, index = results.length) => {
    if (finished) throw Error("document wave is already closed");
    if (!Number.isSafeInteger(index) || index < 0 || running[index]) throw Error("invalid document ordinal");
    results[index] = undefined;
    const work = graph.run(
      {
        id: "document:" + index,
        admission: documentAdmission,
        cpu: 1,
        resumeTier: 1,
        agingEpochNs: documentAgingEpochNs,
        memoryBytes: task.memoryBytes,
        // Logical planners may suspend with live trees. Preserve enough
        // admission room for a page consumer plus its largest producer leaf.
        memoryHeadroom: documentHeadroom,
        memoryAdmissionClass: "document",
        priority: task.memoryBytes / (320 * 2 ** 20),
        resumePriority: task.memoryBytes / (320 * 2 ** 20) + 1,
        order: task.diagnosticOrder ?? index,
      },
      async (lease) => {
        const submitDocumentFrontier = () => lease.admission.submit();
        const handoff = Boolean(
          task.blockWorkers &&
          (shared.executionPasses?.phaseHandoff ?? process.env.AIRI_COMPILER_PHASE_HANDOFF === "1"),
        );
        // File-backed jobs carry the snapshot's hash and UTF-8 byte length even
        // when Markdown was not retained inline. The completed frontend checks
        // that hash; UTF-8 bytes conservatively bound the UTF-16 text length.
        const sourceLength =
          typeof task.md === "string"
            ? task.md.length
            : Number.isSafeInteger(task.bytes) &&
                task.bytes >= 0 &&
                typeof task.sourcePath === "string" &&
                /^[a-f0-9]{64}$/u.test(task.hash ?? "")
              ? task.bytes
              : null;
        const consumerBytes =
          sourceLength === null ? Infinity : semanticStreamConsumerBaseBytes + sourceLength * 96;
        // Every semantic/page producer is capped at 2 GiB. Streaming retains
        // both parent and consumer, so the parent must admit the entire chain.
        // Unknown source size or insufficient granted headroom uses the same
        // persisted front-only handoff, after the frontend isolate is closed.
        const producerHeadroom = semanticStreamProducerBytes + executor.leafBaseBytes;
        const streamHandoff =
          executor.referenceStreamEligible &&
          handoff &&
          shared.executionPasses?.blockStream &&
          // Ordinary native pages consume the accepted source products
          // directly after the frontend. Priming the old full-page article
          // here would decode and retain an unused second representation.
          !(shared.sharedResources && shared.nativeSourceKey && task.pipeline !== "review") &&
          typeof task.md === "string" &&
          task.sourceEdit === undefined &&
          task.edit === undefined &&
          consumerBytes + producerHeadroom <= documentHeadroom;
        let slot = borrowDocument(task),
          worker = slot.worker,
          port1,
          port2;
        let articleConsumer, nativePageHandoff;
        const spawned = new Map();
        const children = new Set();
        const spawn = (input, onQueued) => {
          const id = "leaf:" + index + ":" + sequence++;
          const promise = leafWorkingMemory(input).then(
            (working) => {
              try {
                return graph.run(
                  {
                    id,
                    admission: {
                      quote: () =>
                        leaves.quote({ affinity: index, residentActivation: working.residentActivation }),
                    },
                    tier: input.kind === "semantic-page" || input.kind === "page-region" ? 2 : 1,
                    // The producer owns input/result aliases until the batch drains.
                    // P owns this leaf's actual cloned input and incremental work.
                    memoryBytes: working.memoryBytes,
                    group: (input.kind === "reading-render-batch" ? "reading-render:" : "blocks:") + index,
                    groupLimit: input.kind === "reading-render-batch" ? Math.min(8, workers) : workers,
                    priority:
                      task.memoryBytes / (320 * 2 ** 20) + 1 + (input.kind === "semantic-page" ? 1 : 0),
                    order: (task.diagnosticOrder ?? index) + (input.ordinal ?? 0) / 1000000,
                  },
                  (context) => {
                    context.event("compute-start", {
                      kind: input.kind ?? "render-block",
                      sourceOrdinal: input.ordinal,
                    });
                    return leaves
                      .run(input, {
                        admission: context.admission,
                        context,
                        workingMemoryBytes: working.memoryBytes,
                      })
                      .then((result) => {
                        context.event("compute-end", {
                          kind: input.kind ?? "render-block",
                          sourceOrdinal: input.ordinal,
                        });
                        return result;
                      });
                  },
                );
              } finally {
                onQueued?.();
              }
            },
            (error) => {
              onQueued?.();
              throw error;
            },
          );
          children.add(promise);
          promise.then(
            () => children.delete(promise),
            () => children.delete(promise),
          );
          return remember(promise);
        };
        const handleResourceMessage = (
          message,
          resourceLease = lease,
          responsePort = port1,
          stream = null,
        ) => {
          const reply = (id, value, error) =>
            responsePort.postMessage(error ? { id, error: serializeError(error) } : { id, value });
          if (message.type === "frontier-ready") {
            // Inline plans have no graph child wave to register.
            if (resourceLease === lease && !stream) submitDocumentFrontier();
            return;
          }
          if (message.type === "search-projection-ready") {
            try {
              onSearchProjectionReady?.(task, message.reference);
              reply(message.id);
            } catch (error) {
              reply(message.id, null, error);
            }
            return;
          }
          if (message.type === "native-page-ready") {
            void (async () => {
              if (
                !nativePageHandoff ||
                resourceLease !== lease ||
                articleConsumer ||
                stream ||
                responsePort !== port1
              )
                throw Error("native page phase has no retired frontend owner");
              const settled = await Promise.allSettled([...children]);
              const failed = settled.find((value) => value.status === "rejected");
              if (failed) throw failed.reason;
              signal?.throwIfAborted();
              if (graph.failure) throw graph.failure;
              const retainedBytes = nativePageHandoff.retainedBytes;
              const releasedBytes = nativePageHandoff.released ? 0 : task.memoryBytes - retainedBytes;
              if (releasedBytes > 0) lease.releaseMemory(retainedBytes);
              nativePageHandoff.released = true;
              // The page isolate owns its structured-cloned references now.
              // Keep only frontend counters here, not a second prepared map.
              nativePageHandoff.front.preparedSemanticBlocks = undefined;
              nativePageHandoff.pageInput.preparedSemanticBlocks = undefined;
              return { releasedBytes, retainedBytes };
            })().then(
              (value) => reply(message.id, value),
              (error) => reply(message.id, null, error),
            );
            return;
          }
          if (message.type === "next-block") {
            if (!stream) return reply(message.id, null, Error("missing semantic result stream"));
            void resourceLease
              .wait(() => stream.next())
              .then(
                (value) => reply(message.id, value),
                (error) => reply(message.id, null, error),
              );
            return;
          }
          // The frontend requests citations only on a real cache miss, using
          // its resolved source chunks. Its own preparation overlaps the rest
          // of Markdown compilation without preempting every cached document.
          if (message.type === "spawn") spawned.set(message.ticket, spawn(message.task));
          else if (message.type === "join") {
            const promise = spawned.get(message.ticket);
            if (!promise) return reply(message.id, null, Error("unknown leaf ticket"));
            const completed = completedLeaves.get(promise);
            if (completed) return reply(message.id, completed.value, completed.error);
            void resourceLease
              .wait(() => promise)
              .then(
                (value) => reply(message.id, value),
                (error) => reply(message.id, null, error),
              );
          } else if (message.type === "batch") {
            void resourceLease
              .wait(async () => {
                const pageComplete = [];
                const {
                  semanticParts,
                  semanticPrefixes,
                  retainedBytes: _retainedBytes,
                  ...leafShared
                } = message.shared;
                // Borrowed stream products retain the complete document lease
                // through batch reply, frontend retirement and consumer prime.
                let publish = Promise.resolve(),
                  pagePrefix = 0,
                  ownedArticleConsumer;
                const batchAbort = new AbortController();
                const batchSignal = signal ? AbortSignal.any([signal, batchAbort.signal]) : batchAbort.signal;
                const fail = (error) => {
                  if (!batchAbort.signal.aborted) batchAbort.abort(error);
                  ownedArticleConsumer?.stream.end(error);
                };
                if (!stream && semanticParts && semanticPrefixes && streamHandoff) {
                  ownedArticleConsumer = startArticleConsumer(semanticParts, leafShared.analysisKey);
                  articleConsumer = ownedArticleConsumer;
                  ownedArticleConsumer.result.catch(fail);
                }
                // Repairs and highlight batches share this resource handler,
                // but only the semantic producer owns publication and closure.
                const publishReady = (current, blockOrdinal) => {
                  if (!ownedArticleConsumer) return;
                  pageComplete[blockOrdinal] = current;
                  while (pageComplete[pagePrefix]) {
                    const ready = pageComplete[pagePrefix],
                      ordinal = pagePrefix++;
                    publish = publish.then(() =>
                      ownedArticleConsumer.stream.push({
                        ordinal,
                        block: ready.block,
                        semanticPage: ready.semanticPage,
                      }),
                    );
                    publish.catch(fail);
                  }
                };
                try {
                  const values = await runWindowedRegionBatch(
                    message.tasks,
                    { ...leafShared, semanticPrefixes },
                    {
                      workers,
                      signal: batchSignal,
                      spawn,
                      onReady: publishReady,
                      onFused: () => {
                        fusedSemanticPages++;
                      },
                      onFailure: fail,
                      onFrontierQueued: submitDocumentFrontier,
                    },
                  );
                  await publish;
                  batchSignal.throwIfAborted();
                  ownedArticleConsumer?.stream.end();
                  return values;
                } catch (error) {
                  fail(error);
                  await Promise.allSettled([publish]);
                  throw error;
                }
              })
              .then(
                (value) => reply(message.id, value),
                (error) => reply(message.id, null, error),
              );
          } else reply(message.id, null, Error("unknown resource request"));
        };
        const startArticleConsumer = (parts, analysisKey) => {
          if (articleConsumer) throw Error("duplicate semantic consumer");
          // Consumers can be queued behind another document's live model.
          // Their producers must not consume credits needed by that document.
          const budget = new BorrowedReferenceBudget(workers, { metrics: executor.referenceItems });
          const stream = new ReferenceStream(budget, { borrowed: true });
          const finish = Promise.withResolvers();
          finish.promise.catch(() => {});
          const drained = Promise.withResolvers();
          drained.promise.catch(() => {});
          const state = { stream, finish, drained, result: null };
          state.result = graph.run(
            {
              id: "article-consumer:" + index,
              tier: 3,
              memoryBytes: consumerBytes,
              memoryHeadroom: producerHeadroom,
              priority: task.memoryBytes / (320 * 2 ** 20) + 2,
              order: task.diagnosticOrder ?? index,
            },
            async (consumerLease) => {
              const consumerSlot = borrowDocument(task, true),
                consumerWorker = consumerSlot.worker;
              let channel;
              const attach = () => {
                channel = new MessageChannel();
                channel.port1.on("message", (message) =>
                  handleResourceMessage(message, consumerLease, channel.port1, stream),
                );
                return channel.port2;
              };
              try {
                await executeArtifactTask(
                  consumerWorker,
                  {
                    primeSemanticArticle: parts,
                    analysisKey,
                    observationObject: task.sourcePath,
                    cacheRoot: shared.cacheRoot,
                    preparedKey: shared.preparedKey,
                    resourcePlan: shared.resourcePlan
                      ? { ...shared.resourcePlan, memoryBytes: consumerBytes }
                      : undefined,
                  },
                  coordinator,
                  attach(),
                );
                // Prime has consumed the final nextBlock(done), releasing the
                // last held credit. Its worker now owns the compiled article;
                // retire the coordinator's original literal/ready descriptors.
                parts = null;
                drained.resolve();
                channel.port1.close();
                const data = await consumerLease.wait(() => finish.promise);
                return await executeArtifactTask(
                  consumerWorker,
                  {
                    ...data,
                    ...(shared.resourcePlan
                      ? { resourcePlan: { ...shared.resourcePlan, memoryBytes: consumerBytes } }
                      : {}),
                  },
                  coordinator,
                  attach(),
                );
              } catch (error) {
                // Release blocked publishers with the original failure before
                // disposal/worker retirement can surface a generic closed error.
                stream.end(error);
                throw error;
              } finally {
                channel?.port1.close();
                stream.dispose();
                await consumerWorker.terminate();
                documentSlots.delete(consumerSlot);
              }
            },
          );
          state.result.catch((error) => {
            drained.reject(error);
            stream.end(error);
            finish.reject(error);
          });
          return state;
        };
        const attachPort = () => {
          ({ port1, port2 } = new MessageChannel());
          port1.on("message", handleResourceMessage);
        };
        attachPort();
        try {
          let result = await executeArtifactTask(
            worker,
            {
              ...shared,
              ...(shared.resourcePlan
                ? { resourcePlan: { ...shared.resourcePlan, memoryBytes: task.memoryBytes } }
                : {}),
              task,
              frontOnly: handoff,
              offerSearchProjection: Boolean(onSearchProjectionReady),
            },
            coordinator,
            port2,
          );
          // Cache hits and plans without a region batch still close the
          // opening frontier before page handoff or final result delivery.
          submitDocumentFrontier();
          if (result.frontHandoff) {
            const front = result;
            await Promise.allSettled([...children]);
            port1.close();
            await worker.terminate();
            documentSlots.delete(slot);
            // The retired frontend cannot join these tickets again. Remove
            // the last strong keys for remembered producer/citation results.
            spawned.clear();
            const pageInput = {
              ...shared,
              ...(shared.resourcePlan
                ? { resourcePlan: { ...shared.resourcePlan, memoryBytes: task.memoryBytes } }
                : {}),
              task,
              frontHandoff: front.frontHandoff,
              offerSearchProjection: Boolean(onSearchProjectionReady),
              preparedSemanticBlocks: front.preparedSemanticBlocks,
            };
            if (articleConsumer) {
              // Resolve finish before suspending so a primed consumer can run.
              // Retire the full producer lease only after its isolate is gone
              // and prime has drained every borrowed queue/held descriptor.
              articleConsumer.finish.resolve(pageInput);
              result = await lease.wait(async () => {
                await articleConsumer.drained.promise;
                lease.releaseMemory(Math.min(256 * 2 ** 20, task.memoryBytes));
                return articleConsumer.result;
              });
            } else {
              // This finite page tail has no live frontend or producer children.
              // Keep its complete memory charge, while smaller documents can
              // fill the gap that cannot yet fit the next large planner.
              lease.allowDocumentBackfill();
              slot = borrowDocument(task, true);
              worker = slot.worker;
              attachPort();
              if (sourceLength !== null && task.sourceEdit === undefined && task.edit === undefined) {
                // This state is created only after the old frontend has joined.
                // Unknown lengths and retained edit snapshots keep their full
                // input charge, outside the cold page-consumer quotation.
                nativePageHandoff = {
                  front,
                  pageInput,
                  released: false,
                  retainedBytes: Math.min(task.memoryBytes, consumerBytes + 256 * 2 ** 20),
                };
                pageInput.nativePageMemoryHandoff = true;
              }
              result = await executeArtifactTask(worker, pageInput, coordinator, port2);
            }
            for (const group of ["counters", "code"]) {
              for (const [name, value] of Object.entries(front[group]))
                result[group][name] = (result[group][name] ?? 0) + value;
            }
            result.syntax = { ...front.syntax, ...result.syntax, semanticPhaseHandoff: 1 };
            const page = result.documentTimings;
            const merged = { ...front.documentTimings, ...page };
            for (const [name, value] of Object.entries(front.documentTimings))
              if (
                typeof value === "number" &&
                typeof page[name] === "number" &&
                !["startedAtMs", "totalMs"].includes(name)
              )
                merged[name] = value + page[name];
            merged.semanticWorkerHandoffMs =
              page.startedAtMs - front.documentTimings.startedAtMs - front.documentTimings.documentNodeMs;
            merged.startedAtMs = front.documentTimings.startedAtMs;
            merged.totalMs = performance.timeOrigin + performance.now() - merged.startedAtMs;
            result.documentTimings = merged;
            for (const name of ["workerInputReads", "workerInputBytes"]) result[name] += front[name];
          }
          await Promise.allSettled([...children]);
          results[index] = result;
          await onResult?.(index, result);
          return result;
        } catch (error) {
          if (articleConsumer) {
            articleConsumer.stream.end(error);
            articleConsumer.finish.reject(error);
            await Promise.allSettled([articleConsumer.result]);
          }
          throw withDiagnosticContext(error, {
            stage: "render",
            collection: task.collection,
            file: task.sourcePath,
            document: task.id,
          });
        } finally {
          port1.close();
          // Ordinary document tasks publish their reusable products before
          // completing. Join the isolate before surrendering its memory lease;
          // an idle worker here has no resident owner or retained edit state.
          await worker.terminate();
          documentSlots.delete(slot);
          slot.busy = false;
          await Promise.allSettled([...children]);
        }
      },
    );
    // A collection may fail before its producer has closed the wave. Own every
    // rejection immediately; finish still reports failures in submission order.
    work.catch(() => {});
    running[index] = work;
    return index;
  };
  const finish = () =>
    (finished ??= (async () => {
      try {
        const settled = await Promise.allSettled(running);
        // A borrowed graph also owns indexes and prepared outputs. Joining the
        // document group must not introduce a barrier on those consumers.
        if (owned || graph.failure) await graph.drain();
        const failures = settled
          .filter((result) => result.status === "rejected")
          .map((result) => result.reason);
        if (failures.length)
          throw new AggregateError(failures, failures.map((error) => error.message).join("\n"));
        return {
          results,
          counters: {
            workersStarted,
            taskGraphPeakCpu: graph.peakCpu,
            taskGraphMemoryCapacityBytes: graph.memoryBytes,
            taskGraphMemoryExpansionAttempts: graph.memoryExpansionAttempts,
            taskGraphMemoryExpansionGrowths: graph.memoryExpansionGrowths,
            taskGraphMemoryExpansionBytes: graph.memoryExpansionBytes,
            taskGraphPeakQueued: graph.peakQueued,
            taskGraphScheduleMs: Number(graph.scheduleNs) / 1e6,
            taskGraphPeakTaskReservedBytes: graph.peakMemory,
            taskGraphLeafHeapReservation: leafHeapBytes,
            taskGraphResultReservation: resultBytes,
            taskGraphExclusiveReferenceReservationBytes: resultBytes,
            taskGraphPeakBorrowedReferenceItems: executor.referenceItems.peak,
            taskGraphFusedSemanticPages: fusedSemanticPages,
            ...leaves.counters(),
            peakReservedBytes: graph.peakMemory + coordinatorBytes + leafHeapBytes + resultBytes,
          },
        };
      } finally {
        await Promise.all([...documentSlots].map((slot) => slot.worker.terminate()));
        if (owned) await executor.close();
      }
    })());
  return {
    enqueue,
    finish,
    async close(error) {
      if (error) graph.stop(error);
      return finish();
    },
  };
}

/** Submit a complete batch through the same owner used by collection waves. */
export async function runGraphArtifactPool(url, tasks, plan, shared, coordinator, options = {}) {
  const pool = createGraphArtifactPool(url, plan, shared, coordinator, {
    ...options,
    minimumDocumentBytes: tasks.reduce((maximum, task) => Math.max(maximum, task.memoryBytes ?? 1), 0),
  });
  try {
    for (const task of tasks) pool.enqueue(task);
  } catch (error) {
    await Promise.allSettled([pool.close(error)]);
    throw error;
  }
  return pool.finish();
}
