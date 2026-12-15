/** Frozen body results can prepare the ordinary native memo before publication.
 * The body owns one host grant; both schedulers exchange its remaining CPU and
 * future memory. Final output ownership still belongs to minimap-prebuild. */
import { stat } from "node:fs/promises";
import { CompilerSession, digest } from "../../storage/store.mjs";
import { createMinimapExecution } from "./minimap-execution.mjs";
import { createMinimapPagePool } from "./minimap-page-pool.mjs";
import { prepareNativeMinimapProducer, nativeMinimapProducer } from "../browser/minimap-native-producer.mjs";
import { nativeMinimapRequest, verifyNativeMinimapRequest } from "../delivery/minimap-native-request.mjs";
import { nativeMinimapStyles } from "../delivery/minimap-native-publication.mjs";
import { prepareNativeAreaKernel } from "../../../scripts/build-native-area.mjs";

export function createNativeBuildPipeline({
  root,
  previous,
  getBudget,
  ensureInputs,
  preparation,
  workers,
  signal,
  deferStart = false,
  onProgress = () => {},
  onFailure = () => {},
}) {
  const lifetime = new AbortController(),
    session = new CompilerSession(root),
    queue = [],
    pending = new Set(),
    offered = new Map();
  let fundedBytes = 0,
    producer,
    inputs,
    closing,
    closed = false,
    failure,
    bodyCommitted = false,
    sequence = 0,
    started = !deferStart;
  const graph = () => {
    const value = getBudget().graph;
    return value && !value.closed ? value : null;
  };
  const changed = () => {
    graph()?.pump();
    execution.resourcesChanged();
  };
  const busy = (wanted, available, minimum) =>
    Object.assign(Error("waiting for shared body/native memory"), {
      code: "HOST_MEMORY_BUSY",
      requestedBytes: wanted,
      availableBytes: available,
      details: { minimumBytes: minimum },
    });
  const resize = async (
    wanted,
    { minimum = wanted, signal: claimSignal = lifetime.signal, admission } = {},
  ) => {
    claimSignal?.throwIfAborted();
    const budget = getBudget(),
      active = graph();
    let available,
      physicalAvailable,
      bodyMemoryHeadroom = 0;
    if (active) {
      // The graph and its fixed runtimes already belong to this physical grant.
      // No await separates the sibling quotation and its reservation below.
      // Reserve the next runnable planner's actual quotation only against a new
      // page. An admitted page must still restore its browser and run its Node
      // continuation to release R; those allocations use the ordinary ledger.
      const nextDocument = admission === "page" ? active.nextDocumentDemand() : null;
      bodyMemoryHeadroom = nextDocument?.memoryBytes ?? 0;
      physicalAvailable = Math.max(
        0,
        Math.min(active.memoryBytes, budget.owner.bytes - budget.fixedMemoryBytes) - active.memory,
      );
      available = Math.max(0, physicalAvailable - bodyMemoryHeadroom);
    } else if (!bodyCommitted) {
      // Serial body consumers do not expose their active quotations. Keep offers
      // as CAS references until their actual transaction has returned capacity.
      available = fundedBytes;
    } else {
      if (wanted > budget.owner.bytes)
        await budget.owner.resize(wanted, { minimum, signal: claimSignal, waitForReclaim: false });
      available = budget.owner.bytes;
    }
    claimSignal?.throwIfAborted();
    if (available < minimum) {
      // The execution scheduler may learn a physical admission ceiling from this
      // error. The body reservation is policy for this new page, not that ceiling:
      // reporting its smaller limit would also strand existing continuations.
      const error = busy(wanted, physicalAvailable ?? available, minimum);
      error.details.bodyMemoryHeadroom = bodyMemoryHeadroom;
      throw error;
    }
    fundedBytes = Math.min(wanted, available);
    graph()?.pump();
  };
  const execution = createMinimapExecution({
    workers,
    signal: lifetime.signal,
    onProgress,
    onResourcesChanged: () => graph()?.pump(),
    // While the body graph is live its owner already charges the process and
    // body workers. Native rows add only their page/service/lane quotations.
    // After that graph closes the ordinary native RSS anchor owns the process.
    rss: () => (graph() ? 0 : process.memoryUsage().rss),
    externalCpu: () => {
      const active = graph();
      return active ? active.cpu + Math.max(0, workers - active.workers) : bodyCommitted ? 0 : workers;
    },
    acquire: async (options) => {
      await resize(options.requestedBytes, {
        minimum: options.minimumBytes,
        signal: options.signal,
        admission: options.admission,
      });
      return {
        get bytes() {
          return fundedBytes;
        },
        resize,
        async release() {
          fundedBytes = 0;
          graph()?.pump();
        },
      };
    },
  });
  const pool = createMinimapPagePool({ execution, signal: lifetime.signal, retainIdle: false });
  const fail = (error) => {
    if (failure) return;
    failure = error;
    lifetime.abort(error);
    try {
      onFailure(error);
    } catch (followup) {
      failure = new AggregateError([error, followup], error.message);
    }
  };
  const interrupted = () => fail(signal.reason);
  if (signal?.aborted) interrupted();
  else signal?.addEventListener("abort", interrupted, { once: true });
  const prepareProducer = () =>
    (producer ??= Promise.resolve().then(async () => {
      // Service memory belongs to the native envelope already. A normal native
      // CPU phase shares body CPU and can remain queued through graph retirement;
      // graph.drain must never wait on a bootstrap borrowing its own last byte.
      const permit = await execution.acquireNodeWork({
        workingBytes: 1,
        cpuSlots: 1,
        signal: lifetime.signal,
      });
      try {
        inputs ??= Promise.resolve().then(ensureInputs);
        await inputs;
        await prepareNativeAreaKernel({
          signal: lifetime.signal,
          onUnavailable: (error) => onProgress({ phase: "native-area-fallback", message: error.message }),
        });
        return await prepareNativeMinimapProducer({ session });
      } finally {
        await permit.release();
      }
    }));
  const run = async (row) => {
    const permit = await execution.acquirePage({ sourceBytes: row.sourceBytes });
    try {
      const bytes = await session.store.get(row.pageHash);
      if (!bytes) throw Error("Missing closed native body " + row.page);
      const html = bytes.toString("utf8");
      await permit.resize(bytes.length);
      if (digest(bytes) !== row.pageHash)
        throw Error("Closed native body differs from its producer " + row.page);
      const request = nativeMinimapRequest(html);
      if (!request) return;
      const ownedProducer = await prepareProducer();
      lifetime.signal.throwIfAborted();
      if (request.implementation !== nativeMinimapProducer(ownedProducer).algorithm)
        throw Error("Native prepare producer differs from the frozen body " + row.page);
      const css = nativeMinimapStyles(html);
      verifyNativeMinimapRequest(html, css, request);
      await pool.prepare({
        html,
        css,
        session,
        producer: ownedProducer,
        signal: lifetime.signal,
        execution,
        nativeDemand: request,
        layouts: request.layouts,
        pageName: request.pageName,
        materializeResources: false,
        onCompletedCapture: row.body?.completedCapture,
        previousProduct:
          previous?.minimap?.[row.page]?.product ??
          previous?.minimapFragmentPreviousProducts?.[row.page]?.product,
        onProgress: (value) => onProgress({ page: row.page, ...value }),
      });
      onProgress({ phase: "native-body-prepared", page: row.page, pageHash: row.pageHash });
    } finally {
      await permit.release();
      // retainIdle:false joined the actual worker retirement before returning.
      // With no remaining input, bootstrap capacity belongs to the body again.
      if (!queue.length && pending.size === 1) await execution.releaseIdleReservation();
    }
  };
  function pump() {
    if (!started || closed || failure) return;
    queue.sort((a, b) => b.sourceBytes - a.sourceBytes || a.ordinal - b.ordinal);
    while (queue.length && pending.size < workers) {
      const row = queue.shift();
      let work;
      work = Promise.resolve()
        .then(() => run(row))
        .catch(fail)
        .finally(() => {
          pending.delete(work);
          pump();
        });
      pending.add(work);
    }
  }
  return {
    // A sibling may observe its cancellation before this pipeline is joined.
    // Keep the native cause available before the build cancels all owners.
    get failure() {
      return failure;
    },
    get resources() {
      return { cpu: execution.state().cpuSlots, memoryBytes: fundedBytes };
    },
    resourcesChanged: changed,
    // Full-envelope index collectors must retire their real display owners
    // before native services can retain any of the same physical allowance.
    start() {
      started = true;
      pump();
    },
    cancel: fail,
    async offer(page, pageHash, outputs, related) {
      if (closed || failure) throw failure ?? Error("Native body input is closed");
      const key = page + "\0" + pageHash;
      if (offered.has(key)) return;
      // This is metadata for memory admission, never source bytes or authority.
      const info = await stat(session.store.file(pageHash));
      lifetime.signal.throwIfAborted();
      if (offered.has(key)) return;
      const body = await preparation?.body(page, pageHash, outputs, related);
      const row = { page, pageHash, body, sourceBytes: info.size, ordinal: sequence++ };
      offered.set(key, row);
      queue.push(row);
      onProgress({ phase: "native-body-ready", page, pageHash, sourceBytes: info.size });
      pump();
    },
    async finish() {
      bodyCommitted = true;
      started = true;
      changed();
      pump();
      while (pending.size) await Promise.all([...pending]);
      if (failure) throw failure;
      lifetime.signal.throwIfAborted();
      onProgress({ phase: "native-body-pipeline", pages: offered.size, prepared: true });
    },
    close(error) {
      return (closing ??= (async () => {
        closed = true;
        queue.length = 0;
        if (error && !lifetime.signal.aborted) lifetime.abort(error);
        signal?.removeEventListener("abort", interrupted);
        try {
          await Promise.allSettled([...pending]);
        } finally {
          try {
            await pool.close();
          } finally {
            await execution.close();
          }
        }
        if (!error && failure) throw failure;
      })());
    },
  };
}
