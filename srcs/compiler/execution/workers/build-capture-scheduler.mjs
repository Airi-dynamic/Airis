import { captureNativeCollection, runCapture } from "./capture-task-scheduler.mjs";
import { collectionResources, projectResourceBudget } from "../resources/project-resource-budget.mjs";

// The host owns queue hints. Keep them on the submitted task so neither the
// native request nor the execution context read by language adapters changes.
export function captureProjectCollection(project, collect) {
  const task = () => collect();
  task.sourceFileCount = project.configuration?.sourceFiles?.length ?? 0;
  const clangd = project.configuration?.clangd;
  task.needsWideLease = Boolean(
    clangd &&
    (clangd.scope ||
      project.configuration.partialProviders?.length ||
      ["indexJobs", "fileLanes", "queryLanes", "serverLanes"].some((name) => clangd[name] !== undefined)),
  );
  return captureNativeCollection(task);
}

/** Capture orchestration holds no compute slot. Only its real source workers,
 * persistent display runtimes and native collect phase share the body graph. */
export async function createCaptureTaskScheduler(
  executor,
  { tokenizeBytes, tokenizeLanes, resourcePlan, bodySpace = 0 },
) {
  const { graph } = executor;
  const entered = Promise.withResolvers(),
    released = Promise.withResolvers();
  let sequence = 0;
  let collectors = 0;
  const residency = graph.run(
    { id: "capture:display-runtimes", cpu: 0, memoryBytes: tokenizeBytes, priority: 10000, order: -1 },
    async (lease) => {
      entered.resolve(lease);
      await released.promise;
    },
  );
  residency.catch(entered.reject);
  const display = await entered.promise;
  const scope = {
    tokenizeLanes,
    source(bytes, compute, options) {
      return graph.run(
        {
          id: "capture:source:" + sequence++,
          cpu: 1,
          memoryBytes: bytes,
          priority: 1,
          order: options?.order ?? -1,
        },
        compute,
      );
    },
    tokenize(compute) {
      return display.runCpu({ id: "capture:tokenize:" + sequence++, priority: 1, order: -1 }, compute);
    },
    collect(compute) {
      // The graph already owns the coordinator and display runtimes. Charge
      // exactly what this child can use, including concurrent project replays.
      const capacity = {
        ...resourcePlan,
        workers: graph.workers,
        memoryBytes: graph.memoryBytes - tokenizeBytes - bodySpace,
        compression: Math.min(resourcePlan.compression, graph.workers),
      };
      // Start with two equal leases. Small projects can become ready before
      // either large source inventory. Filling a third slot at that point
      // delays both large jobs. Split the later independent work three ways
      // only when every share retains at least four CPUs and 8 GiB.
      const split =
        collectors++ >= 2 &&
        !compute.needsWideLease &&
        bodySpace > 0 &&
        Number(process.env.AIRI_COMMAND_INDEX_MISSES) >= 3 &&
        capacity.workers >= 13 &&
        capacity.memoryBytes >= 24 * 2 ** 30 &&
        capacity.io >= 3 &&
        capacity.compression >= 3;
      const wide = collectionResources(capacity);
      const resources = split
        ? projectResourceBudget({ ...capacity, workers: capacity.workers - 1 }, 3)
        : wide;
      if (split) {
        // The graph can admit two smaller jobs beside one wide job when
        // document memory is idle. It tracks CPU and bytes, not I/O lanes.
        for (const field of ["io", "compression"])
          resources[field] = Math.min(resources[field], Math.floor((capacity[field] - wide[field]) / 2));
      }
      return graph.run(
        {
          id: "capture:collect:" + sequence++,
          cpu: resources.workers,
          memoryBytes: resources.memoryBytes,
          // Let the highest priority waiting collector accumulate enough
          // memory. Document continuations have their own admission class.
          memoryAdmissionClass: "native-collection",
          // Start larger ready projects early. The graph continues to age
          // waiting tasks and to charge the same CPU and memory leases.
          priority: 10000 + (compute.sourceFileCount ?? 0),
          order: -1,
          // A failed native producer cannot yield publishable documents. Stop
          // queued collectors even when ordinary document errors are aggregated.
          failFast: true,
        },
        () => runCapture({ ...scope, exclusive: true, resources }, compute),
      );
    },
  };
  return {
    run: (compute) => runCapture(scope, compute),
    async close() {
      // The caller first joins producers and actually closes readerCodePool.
      released.resolve();
      await residency;
    },
  };
}
