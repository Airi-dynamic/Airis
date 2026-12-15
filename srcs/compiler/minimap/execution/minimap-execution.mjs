/** One command owns Node residency, page inputs and every native browser lane.
 * Scheduling is host policy and never enters native proof/layout programs. */
import "../../../scripts/config/hardware.mjs";
import { cpuWorkers } from "../../execution/execution-access.mjs";
import { acquireHostMemory } from "../../execution/resources/host-memory-budget.mjs";
const GiB = 2 ** 30;

export const minimapPageQuote = (sourceBytes) => 8 * sourceBytes;

export function createMinimapExecution({
  signal,
  onProgress = () => {},
  workers = cpuWorkers(),
  browserCpuSlots = 2,
  acquire = acquireHostMemory,
  rss = () => process.memoryUsage().rss,
  nodeBaseBytes = 2 * GiB,
  retryMs = 1000,
  externalCpu = () => 0,
  onResourcesChanged = () => {},
} = {}) {
  const pages = new Map(),
    lanes = new Map(),
    waiting = [],
    observedBrowserBases = new Map(),
    ownerBrowserBases = new WeakMap();
  let lease,
    tail = Promise.resolve(),
    pumping = false,
    scheduled = false,
    rerun = false,
    timer,
    closed = false,
    nextId = 0,
    peakBytes = 0,
    admissionCeiling = Infinity,
    openingFrontier;
  if (!Number.isSafeInteger(browserCpuSlots) || browserCpuSlots < 1)
    throw Error("invalid minimap browser CPU slots");
  const cpu = Math.max(1, workers),
    // A lane owns a renderer, Chrome services and its resource delivery work.
    // One renderer slot alone over-admits browsers while body workers run.
    browserCpu = Math.min(cpu, browserCpuSlots),
    idle = new Set();
  const cpuUnavailable = Symbol("sibling CPU owner");
  const workingSetQuote = (bytes) => Math.ceil(Math.max(bytes * 1.5, bytes + 256 * 2 ** 20));
  // Shared size classes can learn below the cold allowance. Larger completed
  // peaks belong only to the actual page owner; unrelated peers never inherit
  // them. Existing rows keep their already-funded restore promise below.
  const browserClass = (bytes) => 2 ** Math.ceil(Math.log2(Math.max(1, bytes)));
  const initialSetupQuote = (row) =>
    Math.max(
      observedBrowserBases.get(browserClass(row.sourceBytes)) ?? 2 * GiB,
      row.owner ? (ownerBrowserBases.get(row.owner) ?? 0) : 0,
    ) +
    64 * row.sourceBytes;
  // Existing lanes restore their own already-funded setup allowance. Learning
  // a different page's class peak cannot retroactively enlarge this promise.
  // Only residency observed in the current setup may exceed its funded quote.
  const setupQuote = (row) =>
    Math.max(
      row.fundedSetupBytes ?? initialSetupQuote(row),
      row.setupResidentBytes ? workingSetQuote(row.setupResidentBytes) : 0,
    );
  const browserQuote = (row) =>
    row.phase === "browser-work" && row.workResidentBytes
      ? workingSetQuote(row.workResidentBytes)
      : setupQuote(row);
  const laneQuote = (row) =>
    row.phase === "node-pending"
      ? 0
      : row.phase === "node"
        ? (row.nodeWorkingBytes ?? row.nodeFallbackBytes ?? browserQuote(row))
        : browserQuote(row);
  const cpuQuote = (row) => (row.phase === "node-pending" ? 0 : (row.cpuSlots ?? 1));
  const usedCpu = () => [...lanes.values()].reduce((sum, row) => sum + cpuQuote(row), 0);
  const freeCpu = () => Math.max(0, cpu - usedCpu() - externalCpu());
  const state = (nodeRss = rss()) => {
    const pageBytes = [...pages.values()].reduce((n, r) => n + minimapPageQuote(r.sourceBytes), 0),
      nodeBytes = Math.max(pageBytes, nodeRss),
      // The original command bootstrap now explicitly owns sibling native
      // services (esbuild). Node RSS must not absorb and erase this child owner.
      nativeServiceBytes = nodeBaseBytes,
      laneBytes = [...lanes.values()].reduce((n, r) => n + laneQuote(r), 0);
    // Unverified inputs leave room for at least one runnable browser. Otherwise
    // a queue of retained HTML could consume all admission before any can run.
    const pendingBrowser = [...pages.values()].filter((row) => row.mayNeedBrowser).map(browserQuote);
    const launchHeadroom = pendingBrowser.length ? Math.max(0, Math.min(...pendingBrowser) - laneBytes) : 0;
    const transitionCapacity = Math.max(0, ...[...lanes.values()].map((row) => row.transitionCapacity ?? 0)),
      borrowedTransitionBytes = [...lanes.values()].reduce(
        (sum, row) =>
          sum + (row.borrowingTransition ? Math.max(0, laneQuote(row) - (row.transitionBaseBytes ?? 0)) : 0),
        0,
      );
    // A prepared lane transfers its freed setup capacity into shared restore
    // credit. Initial setup is already fully present in laneBytes and creates
    // no second reservation. A restore borrows only its increase over work.
    const setupTransitionHeadroom = Math.max(0, transitionCapacity - borrowedTransitionBytes);
    const nodeRows = [...lanes.values()].filter(
        (row) => row.phase === "node" || row.phase === "node-pending",
      ),
      nodeLanes = nodeRows.length,
      nodePendingLanes = nodeRows.filter((row) => row.phase === "node-pending").length,
      nodeLaneBytes = nodeRows.reduce((sum, row) => sum + laneQuote(row), 0),
      browserLaneBytes = laneBytes - nodeLaneBytes;
    const activeBytes = nodeBytes + nativeServiceBytes + laneBytes,
      grantedBytes = lease?.bytes ?? 0;
    return {
      workers: cpu,
      browserCpuSlots: browserCpu,
      cpuSlots: usedCpu(),
      pages: pages.size,
      lanes: lanes.size,
      frontierOpening: openingFrontier !== undefined,
      browserLanes: lanes.size - nodeLanes,
      nodeLanes,
      nodePendingLanes,
      waiting: waiting.length,
      nodeBytes,
      nativeServiceBytes,
      pageBytes,
      laneBytes,
      nodeLaneBytes,
      browserLaneBytes,
      activeBytes,
      fundedFreeBytes: Math.max(0, grantedBytes - activeBytes),
      launchHeadroom,
      setupTransitionHeadroom,
      transitionCapacity,
      borrowedTransitionBytes,
      requestedBytes: activeBytes + launchHeadroom + setupTransitionHeadroom,
      grantedBytes,
      peakBytes,
      observedBrowserBases: Object.fromEntries(observedBrowserBases),
    };
  };
  const emit = (phase, detail = {}) => onProgress({ phase, ...state(), ...detail });
  const serial = (operation) => {
    const result = tail.then(operation);
    tail = result.catch(() => {});
    return result;
  };
  const notifyIdle = () => {
    if (!pages.size && !lanes.size)
      for (const resolve of idle) {
        resolve();
        idle.delete(resolve);
      }
  };
  const resize = async (
    admissionSignal = signal,
    minimumBytes,
    wanted = state().requestedBytes,
    admission,
  ) => {
    // This queue already owns retry/wakeup. Host reclaim still receives the
    // physical deficit, but its polling must not block CPU-only continuations
    // behind a browser restore in the shared row mutation order.
    if (!lease)
      lease = await acquire({
        requestedBytes: wanted,
        minimumBytes: wanted,
        purpose: "native minimap command",
        signal: admissionSignal,
        waitForReclaim: false,
        admission,
      });
    else
      await lease.resize(wanted, {
        minimum: Math.min(wanted, minimumBytes ?? wanted),
        signal: admissionSignal,
        waitForReclaim: false,
        admission,
      });
    peakBytes = Math.max(peakBytes, lease.bytes);
  };
  const remove = (item) => {
    const index = waiting.indexOf(item);
    if (index >= 0) waiting.splice(index, 1);
    item.signal?.removeEventListener("abort", item.abort);
  };
  const reject = (item, error) => {
    remove(item);
    item.reject(error);
  };
  const wake = () => {
    if (closed) return;
    if (pumping) {
      rerun = true;
      return;
    }
    if (scheduled) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      void pump().catch((error) => {
        for (const item of [...waiting]) reject(item, error);
      });
    });
  };
  const later = () => {
    if (!closed && !timer && waiting.length) {
      timer = setTimeout(() => {
        timer = undefined;
        admissionCeiling = Infinity;
        wake();
      }, retryMs);
    }
  };
  // Only a first lane that really obtained memory can open this barrier.
  // Its siblings remain ordinary executable demands; no extra ticket is held.
  const submitProfileFrontier = (owner) => {
    if (owner !== undefined && openingFrontier === owner) {
      openingFrontier = undefined;
      wake();
    }
  };
  const permit = (kind, row) => {
    let released = false;
    return {
      get cpuSlots() {
        return row.cpuSlots ?? 1;
      },
      async enterCpuPhase({ cpuSlots, signal: phaseSignal = row.signal } = {}) {
        if (!Number.isSafeInteger(cpuSlots) || cpuSlots < 1) throw Error("invalid minimap Node CPU slots");
        await serial(() => {
          if (closed || released || row.phase !== "node") throw Error("closed or non-Node minimap CPU phase");
          phaseSignal?.throwIfAborted();
          // Only CPU changes here. Keep N and the Node phase while returning the old
          // CPU grant before waiting, so phase changes cannot hold CPU for children.
          row.cpuSlots = 0;
          emit("minimap-node-cpu-pending", { nodeWorkingBytes: laneQuote(row) });
        });
        return new Promise((resolve, rejectPromise) => {
          const item = {
            kind: "cpu-phase",
            row,
            cpuSlots,
            signal: phaseSignal,
            resolve,
            reject: rejectPromise,
          };
          item.abort = () => {
            reject(item, item.signal.reason);
            wake();
          };
          if (closed || released) {
            rejectPromise(Error("closed minimap CPU phase"));
            wake();
            return;
          }
          if (item.signal?.aborted) return item.abort();
          item.signal?.addEventListener("abort", item.abort, { once: true });
          waiting.push(item);
          wake();
        });
      },
      async enterNodePhase({ workingBytes, pending = false, signal: phaseSignal = row.signal } = {}) {
        if (closed || released || kind !== "lane") throw Error("closed, released or non-lane minimap phase");
        if (
          workingBytes !== undefined &&
          (!Number.isSafeInteger(workingBytes) || workingBytes < (pending ? 0 : 1))
        )
          throw Error("invalid minimap Node working bytes");
        if (pending && workingBytes === undefined)
          throw Error("pending Node phase requires a working descriptor");
        phaseSignal =
          phaseSignal === row.signal
            ? phaseSignal
            : AbortSignal.any([row.signal, phaseSignal].filter(Boolean));
        phaseSignal?.throwIfAborted();
        // Browser exit and request drain already happened. Its future allocation
        // is gone; actual retained JS data remains in command Node RSS. Return CPU
        // and scratch, but never let closed browsers hold one another's Node capacity.
        if (workingBytes !== undefined)
          await serial(async () => {
            if (closed || released) throw Error("closed minimap Node transition");
            phaseSignal?.throwIfAborted();
            row.phase = "node-pending";
            row.nodeWorkingBytes = 0;
            row.cpuSlots = 1;
            row.borrowingTransition = false;
            row.transitionBaseBytes = 0;
            row.transitionCapacity = 0;
            if (lease)
              await lease.resize(Math.min(lease.bytes, state().requestedBytes), {
                minimum: 0,
                signal: phaseSignal,
              });
            emit("minimap-node-pending", { nodeWorkingBytes: workingBytes });
          });
        if (closed || released) throw Error("closed minimap Node transition");
        phaseSignal?.throwIfAborted();
        admissionCeiling = Infinity;
        wake();
        // A known shared-product waiter retains actual Node RSS, but no CPU or
        // future scratch while its producer still needs a different lane's work.
        if (pending) return;
        return new Promise((resolve, rejectPromise) => {
          const item = {
            kind: "node-phase",
            row,
            workingBytes,
            resolve,
            reject: rejectPromise,
            signal: phaseSignal,
          };
          item.abort = () => {
            reject(item, item.signal.reason);
            wake();
          };
          if (item.signal?.aborted) return item.abort();
          item.signal?.addEventListener("abort", item.abort, { once: true });
          waiting.push(item);
          wake();
        });
      },
      async enterBrowserPhase({ prepared = false, bytes, signal: phaseSignal = row.signal } = {}) {
        if (closed || released || kind !== "lane") throw Error("closed, released or non-lane browser phase");
        // Node handoff follows browser retirement; only a new lane can launch
        // another browser with a fresh CPU and memory admission.
        if (row.phase === "node" || row.phase === "node-pending")
          throw Error("browser transition after Node retirement");
        if ((prepared || bytes !== undefined) && (!Number.isSafeInteger(bytes) || bytes < 1))
          throw Error("invalid browser boundary residency");
        phaseSignal =
          phaseSignal === row.signal
            ? phaseSignal
            : AbortSignal.any([row.signal, phaseSignal].filter(Boolean));
        phaseSignal?.throwIfAborted();
        if (!prepared && bytes !== undefined)
          await serial(async () => {
            if (closed || released) throw Error("closed minimap browser checkpoint");
            phaseSignal?.throwIfAborted();
            if (row.phase === "node" || row.phase === "node-pending")
              throw Error("browser checkpoint after Node transition");
            // All browser producers and the previous sampler have stopped. Publish
            // current complete-tree PSS separately from the next allocation request:
            // its rollback must not resurrect the historical setup peak.
            row.residentBytes = Math.max(row.residentBytes ?? 0, bytes);
            row.phase = "browser-work";
            row.workResidentBytes = bytes;
            row.setupResidentBytes = undefined;
            row.transitionBaseBytes = workingSetQuote(bytes);
            row.borrowingTransition = false;
            row.transitionCapacity = Math.max(0, row.fundedSetupBytes - row.transitionBaseBytes);
            // This fact exchange may expose shared future R, but can only return or
            // retain today's grant. The queued restore admits real growth normally.
            if (lease)
              await lease.resize(Math.min(lease.bytes, state().requestedBytes), {
                minimum: 0,
                signal: phaseSignal,
              });
            emit("minimap-residency", {
              residentBytes: bytes,
              residentPeakBytes: row.residentBytes,
              browserCheckpoint: true,
            });
          });
        if (closed || released) throw Error("closed minimap browser transition");
        phaseSignal?.throwIfAborted();
        return new Promise((resolve, rejectPromise) => {
          const item = {
            kind: "browser-phase",
            row,
            prepared,
            bytes,
            resolve,
            reject: rejectPromise,
            signal: phaseSignal,
          };
          item.abort = () => {
            reject(item, item.signal.reason);
            wake();
          };
          if (item.signal?.aborted) return item.abort();
          item.signal?.addEventListener("abort", item.abort, { once: true });
          waiting.push(item);
          wake();
        });
      },
      async observeResidency({ bytes, completed = false, signal: phaseSignal = row.signal }) {
        if (released || kind !== "lane" || !Number.isSafeInteger(bytes) || bytes <= 0) return;
        phaseSignal =
          phaseSignal === row.signal
            ? phaseSignal
            : AbortSignal.any([row.signal, phaseSignal].filter(Boolean));
        phaseSignal?.throwIfAborted();
        await serial(async () => {
          if (released) return;
          phaseSignal?.throwIfAborted();
          row.residentBytes = Math.max(row.residentBytes ?? 0, bytes);
          const suspended =
            row.phase === "browser-work" &&
            waiting.some((item) => item.row === row && item.kind === "browser-phase" && !item.prepared);
          if (row.phase === "browser-work") {
            // The completed stage is awaiting its next setup grant and cannot allocate
            // again. Its temporary trees may settle after the boundary sample. Retire
            // that old peak from fresh PSS+SwapPSS, preserving all future restore work.
            // Phase changes and samples share this serial queue: a granted setup can
            // never be shrunk by this suspended-work path.
            if (suspended) row.fundedSetupBytes = Math.max(setupQuote(row), laneQuote(row));
            row.workResidentBytes = suspended ? bytes : Math.max(row.workResidentBytes ?? 0, bytes);
            row.transitionBaseBytes = workingSetQuote(row.workResidentBytes);
            row.transitionCapacity = Math.max(0, row.fundedSetupBytes - row.transitionBaseBytes);
          } else if (row.phase !== "node" && row.phase !== "node-pending")
            row.setupResidentBytes = Math.max(row.setupResidentBytes ?? 0, bytes);
          if (completed) {
            const category = browserClass(row.sourceBytes);
            const base = workingSetQuote(row.residentBytes) - 64 * row.sourceBytes;
            observedBrowserBases.set(
              category,
              Math.min(2 * GiB, Math.max(observedBrowserBases.get(category) ?? 0, base)),
            );
            if (row.owner)
              ownerBrowserBases.set(row.owner, Math.max(ownerBrowserBases.get(row.owner) ?? 0, base));
          }
          // This reports memory already resident. Accept available headroom while
          // retaining the current grant; new claims still require their full quote.
          if (lease)
            try {
              await resize(phaseSignal, lease.bytes);
            } catch (error) {
              if (error.code !== "HOST_MEMORY_BUSY") throw error;
            }
          emit("minimap-residency", {
            residentBytes: row.residentBytes,
            currentResidentBytes: bytes,
            suspendedRetirement: suspended,
            profileCompleted: completed,
          });
        });
        admissionCeiling = Infinity;
        wake();
      },
      async resize(sourceBytes) {
        if (released) throw Error("released minimap residency");
        if (!Number.isSafeInteger(sourceBytes) || sourceBytes < 0)
          throw Error("invalid minimap source bytes");
        return new Promise((resolve, reject) => {
          const item = {
            kind: "resize",
            row,
            sourceBytes,
            resolve,
            reject,
            signal: row.signal,
            abort() {
              rejectItem();
            },
          };
          const rejectItem = () => reject(item.signal?.reason ?? Error("Minimap residency cancelled"));
          // Queue updates too: pressure waits never hold the serial mutation queue.
          item.abort = () => {
            remove(item);
            rejectItem();
          };
          if (item.signal?.aborted) return item.abort();
          item.signal?.addEventListener("abort", item.abort, { once: true });
          waiting.push(item);
          wake();
        });
      },
      async release() {
        if (released) return;
        released = true;
        submitProfileFrontier(row.firstLane);
        for (const item of [...waiting])
          if (item.row === row) reject(item, Error("released minimap residency"));
        try {
          await serial(async () => {
            (kind === "page" ? pages : lanes).delete(row.id);
            if (lease) {
              const wanted = Math.min(lease.bytes, state().requestedBytes);
              await lease.resize(wanted, { minimum: 0 });
            }
            emit("minimap-release");
          });
        } finally {
          notifyIdle();
          admissionCeiling = Infinity;
          wake();
        }
      },
    };
  };
  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      // Already-owned lanes must resume or return capacity before new lanes
      // compete for it. Prepared boundaries request a shrink first; Node and
      // setup restores follow in FIFO order. These categories do not predict an
      // exact net quote: the existing serial admission remains authoritative.
      // Ready main pyramids follow existing restores and precede new browsers:
      // they own immutable inputs, never wait for a foreign producer, and release
      // their scratch on completion. New lanes retain longest-input order.
      const priority = (item) =>
        item.kind === "browser-phase" && item.prepared
          ? 0
          : item.kind === "node-phase" || item.kind === "browser-phase"
            ? 1
            : item.kind === "cpu-phase"
              ? 2
              : item.kind === "node"
                ? 3
                : item.kind === "lane"
                  ? 4
                  : 5;
      for (;;) {
        const candidates = [...waiting].sort(
          (a, b) =>
            priority(a) - priority(b) ||
            (a.kind === "lane" && b.kind === "lane" ? b.sourceBytes - a.sourceBytes : 0),
        );
        let admitted = false;
        for (const item of candidates) {
          if (closed) break;
          if (!waiting.includes(item)) continue;
          if (item.signal?.aborted) {
            reject(item, item.signal.reason);
            continue;
          }
          const needsCpu =
            item.kind === "lane" ||
            item.kind === "node" ||
            item.kind === "cpu-phase" ||
            (item.kind === "node-phase" && cpuQuote(item.row) === 0);
          const requiredCpu = item.kind === "lane" ? browserCpu : 1;
          if (needsCpu && freeCpu() < requiredCpu) continue;
          if (item.kind === "lane" && item.firstLane !== undefined && openingFrontier !== undefined) continue;
          try {
            const value = await serial(async () => {
              if (closed || item.signal?.aborted)
                throw item.signal?.reason ?? Error("Minimap execution closed");
              // A sibling producer can acquire CPU while this serial callback queues.
              // Recheck before committing the native row, in the same JS turn.
              if (needsCpu && freeCpu() < requiredCpu) return cpuUnavailable;
              if (item.kind === "cpu-phase") {
                // N was already admitted and is retained unchanged. CPU exchange must
                // not re-fund future memory reserves or pretend to release that scratch.
                const row = item.row;
                if (row.phase !== "node" || !lanes.has(row.id))
                  throw Error("missing active minimap Node phase");
                row.cpuSlots = Math.max(1, Math.min(item.cpuSlots, freeCpu()));
                try {
                  emit("minimap-node-cpu-phase", {
                    nodeWorkingBytes: laneQuote(row),
                    nodeCpuSlots: row.cpuSlots,
                  });
                } catch (error) {
                  row.cpuSlots = 0;
                  onResourcesChanged();
                  throw error;
                }
                return row.cpuSlots;
              }
              const updating =
                item.kind === "resize" || item.kind === "node-phase" || item.kind === "browser-phase";
              const map = item.kind === "lane" || item.kind === "node" ? lanes : pages,
                row = updating
                  ? item.row
                  : {
                      id: ++nextId,
                      sourceBytes: item.sourceBytes,
                      mayNeedBrowser: item.mayNeedBrowser,
                      signal: item.lifetimeSignal,
                      firstLane: item.firstLane,
                      owner: item.owner,
                    };
              const nodeRss = rss(),
                previousDemand = state(nodeRss),
                previous = {
                  sourceBytes: row.sourceBytes,
                  phase: row.phase,
                  cpuSlots: row.cpuSlots,
                  nodeWorkingBytes: row.nodeWorkingBytes,
                  nodeFallbackBytes: row.nodeFallbackBytes,
                  workResidentBytes: row.workResidentBytes,
                  fundedSetupBytes: row.fundedSetupBytes,
                  setupResidentBytes: row.setupResidentBytes,
                  transitionBaseBytes: row.transitionBaseBytes,
                  transitionCapacity: row.transitionCapacity,
                  borrowingTransition: row.borrowingTransition,
                },
                previousLaneBytes = ["node-phase", "browser-phase"].includes(item.kind)
                  ? laneQuote(row)
                  : undefined;
              const rollback = () => {
                if (updating) Object.assign(row, previous);
                else map.delete(row.id);
                onResourcesChanged();
              };
              if (item.kind === "resize") row.sourceBytes = item.sourceBytes;
              else if (item.kind === "node-phase") {
                // Unknown adapters preserve the exact currently owned quote, including
                // a prepared-work quote; entering Node cannot silently restore setup.
                row.nodeFallbackBytes = item.workingBytes === undefined ? laneQuote(row) : undefined;
                row.phase = "node";
                row.cpuSlots = 1;
                row.nodeWorkingBytes = item.workingBytes;
                if (item.workingBytes !== undefined) {
                  row.borrowingTransition = true;
                  row.transitionBaseBytes = 0;
                  row.transitionCapacity = item.workingBytes;
                }
              } else if (item.kind === "browser-phase") {
                if (row.phase === "node" || row.phase === "node-pending")
                  throw Error("browser transition after Node retirement");
                if (item.prepared) {
                  const restoreBytes = Math.max(setupQuote(row), laneQuote(row)),
                    workBytes = workingSetQuote(item.bytes);
                  // Preserve this owner's actual setup peak, then split its existing
                  // allowance into current work plus the difference needed to restore.
                  // Across lanes only the largest unborrowed difference must stay free.
                  row.fundedSetupBytes = restoreBytes;
                  row.phase = "browser-work";
                  row.workResidentBytes = item.bytes;
                  row.setupResidentBytes = undefined;
                  row.transitionBaseBytes = workBytes;
                  row.transitionCapacity = Math.max(0, restoreBytes - workBytes);
                  row.borrowingTransition = false;
                } else {
                  // Preserve currently resident work, but retire the earlier setup peak
                  // at the prepared boundary. Normal restore deficit stays within R.
                  row.setupResidentBytes = row.workResidentBytes ?? row.setupResidentBytes;
                  row.phase = "browser-setup";
                  row.workResidentBytes = undefined;
                  row.borrowingTransition = row.transitionBaseBytes !== undefined;
                }
              } else {
                if (item.kind === "node") {
                  row.phase = "node";
                  row.nodeWorkingBytes = item.workingBytes;
                  row.cpuSlots = Math.max(1, Math.min(item.cpuSlots, freeCpu()));
                } else if (item.kind === "lane") {
                  row.cpuSlots = browserCpu;
                  row.fundedSetupBytes = initialSetupQuote(row);
                }
                map.set(row.id, row);
              }
              try {
                // A completed setup that shrinks its actual lane allocates nothing.
                // Returning borrowed restore credit can still raise the *future*
                // shared reserve when the measured work grew inside funded setup.
                // Never block this retirement on funding that newly restored reserve:
                // every subsequent real setup/Node allocation still needs admission.
                // Existing continuations may spend only actual funded space above all
                // active quotes, even when the desired future reserve is not yet fully
                // funded. Requiring that entire reserve again can strand every lane.
                // New work still funds the complete envelope before entering.
                const phase = ["node-phase", "browser-phase"].includes(item.kind),
                  decreasing = phase && laneQuote(row) <= previousLaneBytes,
                  residentExchange = item.kind === "browser-phase" && item.prepared,
                  demand = state(nodeRss),
                  nonGrowingContinuation =
                    item.kind === "browser-phase" &&
                    !item.prepared &&
                    previous.phase !== "node" &&
                    previous.phase !== "node-pending" &&
                    laneQuote(row) <= previousLaneBytes &&
                    demand.requestedBytes <= previousDemand.requestedBytes,
                  fundedBytes = lease?.bytes ?? previousDemand.requestedBytes,
                  // Actual observations can discover a pre-existing grant deficit. An
                  // owned continuation consumes funded free reserve before requesting
                  // more; it never repays old observation debt just to finish. Returning
                  // borrowed future reserve is not an allocation. Keep the full A visible.
                  extraFunding = Math.max(
                    0,
                    demand.activeBytes - Math.max(previousDemand.activeBytes, fundedBytes),
                  ),
                  minimumBytes =
                    decreasing || residentExchange || nonGrowingContinuation
                      ? Math.min(demand.requestedBytes, fundedBytes)
                      : phase
                        ? Math.min(demand.requestedBytes, fundedBytes + extraFunding)
                        : demand.requestedBytes;
                if (!decreasing && minimumBytes > Math.max(admissionCeiling, lease?.bytes ?? 0))
                  throw Object.assign(Error("waiting for host memory"), {
                    code: "HOST_MEMORY_BUSY",
                    availableBytes: admissionCeiling,
                    requestedBytes: demand.requestedBytes,
                    details: { minimumBytes },
                  });
                await resize(
                  item.signal,
                  minimumBytes,
                  demand.requestedBytes,
                  item.kind === "page" ? "page" : undefined,
                );
              } catch (error) {
                if (error.code === "HOST_MEMORY_BUSY" && Number.isFinite(error.availableBytes))
                  admissionCeiling = Math.min(admissionCeiling, error.availableBytes);
                rollback();
                throw error;
              }
              if (closed || item.signal?.aborted) {
                rollback();
                await resize(undefined, lease?.bytes);
                throw item.signal?.reason ?? Error("Minimap execution closed");
              }
              // Set only for a successful first-lane grant, before promise transfer.
              const opensFrontier = item.kind === "lane" && item.firstLane !== undefined;
              if (opensFrontier) openingFrontier = item.firstLane;
              try {
                if (item.kind === "node-phase")
                  emit("minimap-node-phase", { nodeWorkingBytes: item.workingBytes, previousLaneBytes });
                else if (item.kind === "browser-phase")
                  emit("minimap-browser-phase", {
                    prepared: item.prepared,
                    currentResidentBytes: item.bytes,
                    previousLaneBytes,
                  });
                else if (item.kind === "node")
                  emit("minimap-node-admit", {
                    nodeWorkingBytes: item.workingBytes,
                    nodeCpuSlots: row.cpuSlots,
                  });
                else emit("minimap-admit");
              } catch (error) {
                if (opensFrontier) submitProfileFrontier(row.firstLane);
                rollback();
                if (lease) await lease.resize(Math.min(lease.bytes, state().requestedBytes), { minimum: 0 });
                notifyIdle();
                throw error;
              }
              return updating ? undefined : permit(item.kind, row);
            });
            if (value === cpuUnavailable) continue;
            // Cancellation can run after the serial grant commits but before this
            // promise continuation transfers its permit. Retire that unclaimed grant
            // too; resolving an already-rejected acquisition would otherwise leak it.
            if (!waiting.includes(item) || item.signal?.aborted) {
              remove(item);
              if (item.kind === "lane" || item.kind === "node" || item.kind === "page") await value.release();
              item.reject(item.signal?.reason ?? Error("Minimap acquisition cancelled"));
              continue;
            }
            remove(item);
            item.resolve(value);
            if (["node-phase", "browser-phase"].includes(item.kind)) {
              admissionCeiling = Infinity;
              rerun = true;
            }
            // New active RPC demands can arrive while admission awaits memory. Use
            // the current waiting frontier after every grant, rather than finishing
            // a stale list of lower-priority first-lane candidates.
            admitted = true;
            break;
          } catch (error) {
            if (error.code === "HOST_MEMORY_BUSY") {
              const now = Date.now();
              if (item.lastWaitLog === undefined || now - item.lastWaitLog >= 60000) {
                item.lastWaitLog = now;
                emit("minimap-wait-memory", {
                  claim: item.kind,
                  sourceBytes: item.sourceBytes,
                  neededBytes: error.details?.minimumBytes ?? error.requestedBytes,
                  desiredBytes: error.requestedBytes,
                  availableBytes: error.availableBytes,
                });
              }
            } else reject(item, error);
          }
        }
        if (!admitted) break;
      }
    } finally {
      pumping = false;
      if (rerun) {
        rerun = false;
        wake();
      } else later();
    }
  }
  const claim = (
    kind,
    {
      sourceBytes,
      signal: localSignal = signal,
      lifetimeSignal = localSignal,
      mayNeedBrowser = true,
      firstLane,
      owner,
      workingBytes,
      cpuSlots = cpu,
    } = {},
  ) => {
    if (
      kind === "node" &&
      (!Number.isSafeInteger(workingBytes) ||
        workingBytes < 1 ||
        !Number.isSafeInteger(cpuSlots) ||
        cpuSlots < 1)
    )
      return Promise.reject(Error("invalid minimap Node work"));
    if (!Number.isSafeInteger(sourceBytes) || sourceBytes < 0)
      return Promise.reject(Error("invalid minimap source bytes"));
    if (closed || signal?.aborted || localSignal?.aborted)
      return Promise.reject(localSignal?.reason ?? signal?.reason ?? Error("Minimap execution closed"));
    return new Promise((resolve, rejectPromise) => {
      const item = {
        kind,
        sourceBytes,
        workingBytes,
        cpuSlots,
        signal: localSignal,
        lifetimeSignal,
        mayNeedBrowser,
        firstLane,
        owner,
        resolve,
        reject: rejectPromise,
      };
      item.abort = () => {
        reject(item, localSignal.reason);
        wake();
      };
      localSignal?.addEventListener("abort", item.abort, { once: true });
      waiting.push(item);
      wake();
    });
  };
  const abort = () => {
    for (const item of [...waiting]) reject(item, signal.reason);
  };
  signal?.addEventListener("abort", abort, { once: true });
  return {
    workers: cpu,
    state,
    submitProfileFrontier,
    resourcesChanged() {
      admissionCeiling = Infinity;
      wake();
    },
    acquirePage: (options) => claim("page", options),
    acquireLane: (options) => claim("lane", options),
    // Independent pyramids retain their browser owner's row. Admit their N in
    // addition to R, behind browser restores but ahead of new lanes, with free CPU.
    acquireNodeWork: (options) => claim("node", { ...options, sourceBytes: 0, mayNeedBrowser: false }),
    // The caller must first retire its idle service runtimes. Active rows and
    // queued acquisitions keep their real ownership; the next claim funds the
    // ordinary bootstrap envelope again before starting any work.
    releaseIdleReservation: () =>
      serial(async () => {
        if (closed || pages.size || lanes.size || waiting.length || !lease) return;
        await lease.resize(0, { minimum: 0 });
        emit("minimap-idle-reservation-release");
      }),
    async close() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      for (const item of [...waiting]) reject(item, signal?.reason ?? Error("Minimap execution closed"));
      await tail;
      if (pages.size || lanes.size) await new Promise((resolve) => idle.add(resolve));
      await serial(async () => {
        await lease?.release();
        emit("minimap-command-release");
      });
    },
  };
}
