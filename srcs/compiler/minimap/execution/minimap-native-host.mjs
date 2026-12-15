/** Browser lifetime and scheduling only. Visual code imports no host adapter. */
import { availableParallelism } from "node:os";
import { createNativeMinimapFragmentDispatcher } from "../source/minimap-native-dispatch.mjs";
import puppeteer from "puppeteer-core";
import { createMinimapExecution } from "./minimap-execution.mjs";
import { cpuWorkers } from "../../execution/execution-access.mjs";
import { nativeMinimapBrowserOptions } from "../browser/minimap-native-browser-contract.mjs";
import { minimapBrowserResidency } from "./minimap-browser-residency.mjs";
import { createMinimapNativeProfile } from "./minimap-native-profile.mjs";

const cpuLimit = () => Math.max(1, Math.min(cpuWorkers(), availableParallelism()));

function evaluateOperation(fn, args) {
  const source = typeof fn === "function" ? Function.prototype.toString.call(fn) : String(fn);
  const names = [
    ...source.matchAll(/\b(minimapBuild|minimapNativeAtlas|minimapSidebarBuild)\s*\.\s*([\w$]+)/gu),
  ].map((match) => match[1] + "." + match[2]);
  if (names.length === 1 && names[0] === "minimapBuild.measureMany" && Array.isArray(args[1])) {
    const kinds = [...new Set(args[1].map((job) => job.kind))];
    if (kinds.length && kinds.every((kind) => kind === "proof" || kind === "layout"))
      return "evaluate.minimapBuild.measureMany." + kinds.sort().join("+");
  }
  if (names.length) return "evaluate." + [...new Set(names)].join("+");
  if (/\bminimapLosslessEncode\b/u.test(source)) return "evaluate.pixels.encode";
  if (/\bminimapLosslessReady\b/u.test(source)) return "evaluate.pixels.codecReady";
  if (/\.toDataURL\s*\(/u.test(source))
    return /imageSmoothingQuality/u.test(source) ? "evaluate.pixels.reduce" : "evaluate.pixels.crop";
  if (/document\.fonts\.ready/u.test(source)) return "evaluate.fonts.ready";
  return "evaluate.other";
}

/** Observe the capability boundary without serializing resources or changing
 * the visual program. Durations sum concurrent calls; they are not wall time. */
function measureOperation(tables, name, operation, args) {
  const started = performance.now(),
    rows = tables.map((table) => {
      const row = (table[name] ??= { calls: 0, sumMs: 0, maxMs: 0, errors: 0, activeCalls: 0 });
      row.calls++;
      row.activeCalls++;
      return row;
    });
  const finish = (value, failed) => {
    const elapsed = performance.now() - started;
    for (const row of rows) {
      row.activeCalls--;
      row.sumMs += elapsed;
      row.maxMs = Math.max(row.maxMs, elapsed);
      if (failed) {
        row.errors++;
        continue;
      }
      if (ArrayBuffer.isView(value)) row.returnedBytes = (row.returnedBytes ?? 0) + value.byteLength;
      else if (typeof value === "string") {
        const field =
          value.startsWith("data:image/") && value.slice(0, 80).includes(";base64,")
            ? "returnedDataUrlBytes"
            : "returnedCodeUnits";
        row[field] = (row[field] ?? 0) + value.length;
      }
      if (name === "page.screenshot" || name === "cdp.Page.captureScreenshot") {
        const clip = (name === "page.screenshot" ? args[0] : args[1])?.clip;
        if (clip) row.cssPixelArea = (row.cssPixelArea ?? 0) + clip.width * clip.height;
        const bytes = ArrayBuffer.isView(value)
          ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
          : name === "cdp.Page.captureScreenshot" && typeof value?.data === "string"
            ? Buffer.from(value.data, "base64")
            : null;
        if (name === "cdp.Page.captureScreenshot" && bytes)
          row.returnedBytes = (row.returnedBytes ?? 0) + bytes.length;
        if (bytes?.length >= 24 && bytes.readUInt32BE(0) === 0x89504e47)
          row.pixelArea = (row.pixelArea ?? 0) + bytes.readUInt32BE(16) * bytes.readUInt32BE(20);
        else row.unmeasuredAreaCalls = (row.unmeasuredAreaCalls ?? 0) + 1;
      }
    }
    return value;
  };
  let result;
  try {
    result = operation();
  } catch (error) {
    finish(undefined, true);
    throw error;
  }
  return result && typeof result.then === "function"
    ? result.then(
        (value) => finish(value, false),
        (error) => {
          finish(undefined, true);
          throw error;
        },
      )
    : finish(result, false);
}

function observePage(page, tables, beforeClose, browserPhase) {
  const measured = new Set([
    "goto",
    "setContent",
    "addStyleTag",
    "addScriptTag",
    "evaluate",
    "screenshot",
    "close",
  ]);
  const methods = new Map(),
    clients = new WeakMap();
  const observeClient = (client) => {
    if (!clients.has(client)) {
      const bound = new Map();
      clients.set(
        client,
        new Proxy(client, {
          get(target, key) {
            const value = Reflect.get(target, key, target);
            if (typeof value !== "function" || key === "constructor") return value;
            if (!bound.has(key))
              bound.set(
                key,
                key === "send"
                  ? (...args) =>
                      args[0] === "Page.captureScreenshot"
                        ? measureOperation(
                            tables,
                            "cdp.Page.captureScreenshot",
                            () => value.apply(target, args),
                            args,
                          )
                        : value.apply(target, args)
                  : value.bind(target),
              );
            return bound.get(key);
          },
        }),
      );
    }
    return clients.get(client);
  };
  return new Proxy(page, {
    get(target, key) {
      if (key === "minimapBrowserPhase") return browserPhase;
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function" || key === "constructor") return value;
      if (!methods.has(key))
        methods.set(
          key,
          key === "_client"
            ? (...args) => observeClient(Reflect.apply(value, target, args))
            : measured.has(key)
              ? (...args) =>
                  measureOperation(
                    tables,
                    key === "evaluate" ? evaluateOperation(args[0], args) : "page." + key,
                    () =>
                      key === "close" && beforeClose
                        ? Promise.resolve(beforeClose()).then(() => Reflect.apply(value, target, args))
                        : Reflect.apply(value, target, args),
                    args,
                  )
              : value.bind(target),
        );
      return methods.get(key);
    },
  });
}

function observeBrowser(browser, tables, beforePageClose, browserPhase) {
  const methods = new Map();
  return new Proxy(browser, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function" || key === "constructor") return value;
      if (!methods.has(key))
        methods.set(
          key,
          key === "newPage"
            ? (...args) =>
                measureOperation(
                  tables,
                  "browser.newPage",
                  () => Reflect.apply(value, target, args),
                  args,
                ).then((page) => observePage(page, tables, beforePageClose, browserPhase))
            : value.bind(target),
        );
      return methods.get(key);
    },
  });
}

export function executeNativeMinimap(options, render) {
  const started = performance.now(),
    operations = Object.create(null),
    profiles = [],
    laneOwner = {};
  let completed = false;
  const requested = Number(process.env.AIRI_MINIMAP_WORKERS ?? options.jobs.length);
  if (!Number.isSafeInteger(requested) || requested < 1)
    throw Error("AIRI_MINIMAP_WORKERS must be a positive integer");
  const concurrency = Math.min(requested, options.execution?.workers ?? cpuLimit(), options.jobs.length);
  const execution =
    options.execution ??
    createMinimapExecution({ signal: options.signal, onProgress: options.onResourceProgress });
  let pagePermit;
  const pending = (async () => {
    try {
      if (!options.execution)
        pagePermit = await execution.acquirePage({ sourceBytes: Buffer.byteLength(options.html) });
      const lifetime = new AbortController(),
        signal = lifetime.signal,
        browsers = new Set(),
        browserProfiles = new WeakMap();
      const abort = (reason) => {
        if (!signal.aborted) lifetime.abort(reason);
      };
      const interrupted = () => abort(options.signal.reason);
      if (options.signal?.aborted) interrupted();
      else options.signal?.addEventListener("abort", interrupted, { once: true });
      const launchBrowser = async (job) => {
        const profile = await createMinimapNativeProfile({
          sourceBytes: Buffer.byteLength(options.html),
          signal,
        });
        try {
          signal.throwIfAborted();
          const browser = await puppeteer.launch({
            ...nativeMinimapBrowserOptions(job),
            executablePath: options.producer.executable,
            ...(profile ? { userDataDir: profile.userDataDir, env: profile.env } : {}),
          });
          if (profile) browserProfiles.set(browser, profile);
          return browser;
        } catch (error) {
          try {
            await profile?.launchFailed();
          } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], error.message, { cause: cleanupError });
          }
          throw error;
        }
      };
      const nodeFlights = new Set();
      const dispatchNodeWork = ({ workingBytes, cpuSlots = execution.workers, jobIndex }, run) => {
        const pending = (async () => {
          let permit;
          try {
            permit = await execution.acquireNodeWork({
              workingBytes,
              cpuSlots,
              signal,
              lifetimeSignal: signal,
            });
            signal.throwIfAborted();
            const nodeStarted = performance.now();
            try {
              return await run({ enterCpuPhase: (cpuSlots) => permit.enterCpuPhase({ cpuSlots, signal }) });
            } finally {
              if (profiles[jobIndex]) {
                profiles[jobIndex].nodeMs =
                  (profiles[jobIndex].nodeMs ?? 0) + performance.now() - nodeStarted;
                profiles[jobIndex].mainNodeCpuSlots = permit.cpuSlots;
              }
            }
          } catch (error) {
            abort(error);
            throw error;
          } finally {
            await permit?.release();
          }
        })();
        // Attach a rejection observer at creation, before browser capture can
        // suspend. Retain every flight until the page's final join on all paths.
        nodeFlights.add(pending);
        void pending.catch(abort);
        return pending;
      };
      const closing = new Map();
      const close = (browser) => {
        if (closing.has(browser)) return closing.get(browser);
        const child = browser.process(),
          exited =
            !child || child.exitCode !== null || child.signalCode !== null
              ? Promise.resolve()
              : new Promise((resolve) => child.once("exit", resolve));
        const pending = (async () => {
          const timer =
            child &&
            setTimeout(() => {
              if (child.exitCode === null && child.signalCode === null) {
                try {
                  process.platform === "win32" ? child.kill("SIGKILL") : process.kill(-child.pid, "SIGKILL");
                } catch (error) {
                  if (error.code !== "ESRCH") throw error;
                }
              }
            }, 2000);
          timer?.unref();
          try {
            await Promise.race([
              measureOperation([operations], "browser.close", () => browser.close(), []),
              exited,
            ]);
          } finally {
            await exited;
            clearTimeout(timer);
            await browserProfiles.get(browser)?.cleanup();
          }
        })();
        closing.set(browser, pending);
        return pending;
      };
      const stop = () => {
        for (const browser of browsers) void close(browser).catch(() => {});
      };
      signal.addEventListener("abort", stop, { once: true });
      const runProfiles = async (visit) => {
        let next = 0,
          browserLanes = concurrency;
        const retired = () => {
          if (--browserLanes === 0 && !signal.aborted) {
            try {
              options.onBrowserPhaseComplete?.();
            } catch (error) {
              abort(error);
            }
          }
        };
        const assigned = new AbortController(),
          claimSignal = AbortSignal.any([signal, assigned.signal]);
        const claimJob = () => {
          const index = next++;
          // Only acquisition is cancelled. Browsers already processing claimed
          // profiles keep their lifetime/resize signal until the work drains.
          if (next >= options.jobs.length && !assigned.signal.aborted)
            assigned.abort(Error("All minimap profiles assigned"));
          return index;
        };
        const lanes = Array.from({ length: concurrency }, async (_, laneIndex) => {
          const deferred = [];
          let permit, captureError, cleanupError, nodeError, releaseError;
          const capture = async () => {
            try {
              permit = await execution.acquireLane({
                owner: laneOwner,
                sourceBytes: Buffer.byteLength(options.html),
                signal: claimSignal,
                lifetimeSignal: signal,
              });
            } catch (error) {
              if (
                assigned.signal.aborted &&
                !signal.aborted &&
                (error === claimSignal.reason ||
                  error.cause === claimSignal.reason ||
                  error.name === "AbortError")
              )
                return;
              abort(error);
              throw error;
            }
            const laneGrantedMs = performance.now() - started;
            let browser,
              memoryTimer,
              memoryPending,
              memoryTail = Promise.resolve(),
              residentPeak = 0,
              currentResident = 0,
              profileActive = false,
              profileSampled;
            const requests = new Set();
            const trackRequest = (request) => {
              requests.add(request);
              void request.then(
                () => requests.delete(request),
                (error) => {
                  abort(error);
                  requests.delete(request);
                },
              );
            };
            try {
              signal.throwIfAborted();
              let at = claimJob();
              if (at >= options.jobs.length) return;
              browser = await launchBrowser(options.jobs[at]);
              let browserDpr = options.jobs[at].dpr ?? 1;
              browsers.add(browser);
              options.onBrowserProcess?.(browser.process());
              const sampleMemory = () => {
                if (memoryPending) return memoryPending;
                const pending = (async () => {
                  const active = profileActive;
                  const bytes = await minimapBrowserResidency(
                    browser.process(),
                    browserProfiles.get(browser),
                  );
                  if (bytes && active && profileActive) profileSampled = true;
                  if (bytes) {
                    currentResident = bytes;
                    residentPeak = Math.max(residentPeak, bytes);
                    await permit.observeResidency?.({ bytes, signal });
                  }
                })();
                memoryPending = pending;
                memoryTail = pending.then(
                  () => {
                    memoryPending = undefined;
                  },
                  (error) => {
                    memoryPending = undefined;
                    abort(error);
                  },
                );
                return pending;
              };
              const browserPhase = async ({ prepared = false } = {}) => {
                signal.throwIfAborted();
                // Complete the old timer observation, then serialize a fresh
                // PSS+SwapPSS observation with its same-owner phase exchange.
                // A new setup also starts at a completed-work boundary. Retire
                // the previous work peak before queuing its next allocation;
                // that retirement must survive a blocked restore. Other lanes
                // can then spend the real capacity returned by finished work.
                await memoryTail;
                const pending = (async () => {
                  const bytes = await minimapBrowserResidency(
                    browser.process(),
                    browserProfiles.get(browser),
                  );
                  if (!bytes) {
                    // A missing complete-tree proof cannot retire resident work.
                    if (!prepared) await permit.enterBrowserPhase?.({ prepared: false, signal });
                    return;
                  }
                  currentResident = bytes;
                  residentPeak = Math.max(residentPeak, bytes);
                  if (prepared) await permit.observeResidency?.({ bytes, signal });
                  await permit.enterBrowserPhase?.({ prepared, bytes, signal });
                })();
                memoryPending = pending;
                memoryTail = pending.then(
                  () => {
                    memoryPending = undefined;
                  },
                  (error) => {
                    memoryPending = undefined;
                    abort(error);
                  },
                );
                return pending;
              };
              const beforePageClose = async () => {
                await sampleMemory();
                if (!profileSampled) await sampleMemory();
              };
              memoryTimer = setInterval(() => {
                void sampleMemory().catch(abort);
              }, 5000);
              memoryTimer.unref();
              signal.throwIfAborted();
              let version = await browser.version();
              for (;;) {
                signal.throwIfAborted();
                const profileStarted = performance.now(),
                  job = options.jobs[at],
                  profile = {
                    index: at,
                    theme: job.theme,
                    dpr: job.dpr,
                    viewportWidth: job.viewportWidth,
                    viewportHeight: job.viewportHeight,
                    laneIndex,
                    laneGrantedMs,
                    startedMs: profileStarted - started,
                    profileStorage: browserProfiles.get(browser)?.storage ?? "platform",
                    operations: Object.create(null),
                  };
                profiles[at] = profile;
                profileSampled = false;
                profileActive = true;
                try {
                  // A reused browser must reserve the next full source setup before
                  // newPage/setContent can allocate its unknown DOM and fonts.
                  await browserPhase();
                  const complete = await visit(
                    observeBrowser(browser, [operations, profile.operations], beforePageClose, browserPhase),
                    at,
                    trackRequest,
                    version,
                  );
                  if (typeof complete === "function") {
                    profile.nodeWorkingBytes = complete.nodeWorkingBytes;
                    const runNode = async (run) => {
                      const nodeStarted = performance.now();
                      try {
                        return await run({
                          enterCpuPhase: (cpuSlots) => permit.enterCpuPhase({ cpuSlots, signal }),
                        });
                      } finally {
                        profile.nodeMs = (profile.nodeMs ?? 0) + performance.now() - nodeStarted;
                        profile.wallMs = performance.now() - profileStarted;
                        profile.outsideCallsMs = profile.wallMs - profile.callDurationSumMs;
                      }
                    };
                    deferred.push({
                      workingBytes: complete.nodeWorkingBytes,
                      independentMain: complete.independentMain,
                      waitForNodeOwner: complete.waitForNodeOwner,
                      beforeOwner:
                        typeof complete.beforeOwner === "function"
                          ? complete.independentMain
                            ? complete.beforeOwner
                            : () => runNode(complete.beforeOwner)
                          : undefined,
                      beforeOwnerWorkingBytes: complete.beforeOwnerWorkingBytes,
                      afterOwnerWorkingBytes: complete.afterOwnerWorkingBytes,
                      complete: () => runNode(complete),
                    });
                  }
                  profileActive = false;
                  await sampleMemory();
                  if (currentResident && profileSampled)
                    await permit.observeResidency?.({ bytes: currentResident, completed: true, signal });
                } finally {
                  profileActive = false;
                  profile.residentPeakBytes = residentPeak;
                  profile.browserMs = performance.now() - profileStarted;
                  profile.wallMs = profile.browserMs;
                  profile.callDurationSumMs = Object.values(profile.operations).reduce(
                    (sum, row) => sum + row.sumMs,
                    0,
                  );
                  profile.outsideCallsMs = profile.wallMs - profile.callDurationSumMs;
                }
                at = claimJob();
                if (at >= options.jobs.length) return;
                if ((options.jobs[at].dpr ?? 1) !== browserDpr) {
                  await memoryTail;
                  await permit.enterBrowserPhase?.({ prepared: false, signal });
                  const previous = browser;
                  await close(previous);
                  browsers.delete(previous);
                  browser = await launchBrowser(options.jobs[at]);
                  browsers.add(browser);
                  options.onBrowserProcess?.(browser.process());
                  browserDpr = options.jobs[at].dpr ?? 1;
                  version = await browser.version();
                  currentResident = residentPeak = 0;
                }
              }
            } catch (error) {
              abort(error);
              throw error;
            } finally {
              clearInterval(memoryTimer);
              try {
                await memoryTail;
              } catch (error) {
                cleanupError = error;
                abort(error);
              } finally {
                try {
                  if (browser) await close(browser);
                } catch (error) {
                  cleanupError ??= error;
                  abort(error);
                }
                try {
                  await Promise.allSettled([...requests]);
                } catch (error) {
                  cleanupError ??= error;
                  abort(error);
                }
              }
            }
          };
          try {
            await capture();
          } catch (error) {
            captureError = error;
            abort(error);
          }
          retired();
          try {
            const waitsForOwner = (item) => typeof item.waitForNodeOwner === "function";
            const owners = deferred.filter((item) => !waitsForOwner(item)),
              waiters = deferred.filter(waitsForOwner);
            // Browser has actually exited. Release its CPU/scratch before joining
            // independently admitted main jobs, so even a full browser wave can
            // drain without parents holding all CPU while waiting for children.
            if (permit && deferred.every((item) => item.independentMain) && !signal.aborted)
              try {
                await permit.enterNodePhase?.({ workingBytes: 0, pending: true, signal });
                for (const item of deferred) await item.beforeOwner();
              } catch (error) {
                nodeError = error;
                abort(error);
              }
            if (permit && owners.length && !signal.aborted)
              try {
                let workingBytes = 0;
                for (const item of owners) {
                  // Older adapters with no work descriptor retain the old quote.
                  if (
                    !Number.isSafeInteger(item.workingBytes) ||
                    item.workingBytes < (item.independentMain ? 0 : 1)
                  ) {
                    workingBytes = undefined;
                    break;
                  }
                  workingBytes = Math.max(workingBytes, item.workingBytes);
                }
                await permit.enterNodePhase?.({ workingBytes, pending: workingBytes === 0, signal });
              } catch (error) {
                nodeError = error;
                abort(error);
              }
            // Owners have no deferred foreign product dependency. Complete them
            // first, preserving their capture order, before any lane waits for a
            // different owner's product. Result/profile arrays remain job-indexed.
            for (const item of owners)
              try {
                await item.complete();
              } catch (error) {
                nodeError ??= error;
                abort(error);
              }
            for (const item of waiters) {
              if (!signal.aborted)
                try {
                  let workingBytes = item.workingBytes;
                  if (item.beforeOwner && !item.independentMain) {
                    await permit?.enterNodePhase?.({ workingBytes: item.beforeOwnerWorkingBytes, signal });
                    await item.beforeOwner();
                    workingBytes = item.afterOwnerWorkingBytes;
                  }
                  // Return independent article scratch before waiting for the shared
                  // sidebar. A reused product only joins retained data and needs no
                  // new scratch; a remaining producer re-enters with its own quote.
                  await permit?.enterNodePhase?.({ workingBytes, pending: true, signal });
                  await item.waitForNodeOwner();
                  signal.throwIfAborted();
                  if (workingBytes > 0) await permit?.enterNodePhase?.({ workingBytes, signal });
                } catch (error) {
                  nodeError ??= error;
                  abort(error);
                }
              // Even on failure, invoke the original cancellation continuation so
              // captured owner flights and their retained resources fully settle.
              try {
                await item.complete();
              } catch (error) {
                nodeError ??= error;
                abort(error);
              }
            }
          } finally {
            try {
              await permit?.release();
            } catch (error) {
              releaseError = error;
              abort(error);
            }
          }
          const failures = [
            ...new Set(
              [
                signal.aborted ? signal.reason : null,
                captureError,
                cleanupError,
                nodeError,
                releaseError,
              ].filter(Boolean),
            ),
          ];
          if (failures.length === 1) throw failures[0];
          if (failures.length > 1) throw new AggregateError(failures, failures[0].message);
        });
        // Array.from synchronously called acquireLane for every initial lane.
        // The worker's ordered parentPort sends therefore place all RPC demands
        // ahead of this readiness event; no sibling permit must be granted yet.
        try {
          options.onProfileFrontierSubmitted?.();
        } catch (error) {
          abort(error);
        }
        const settled = await Promise.allSettled(lanes);
        const failed = settled.find((row) => row.status === "rejected");
        if (failed) throw signal.reason ?? failed.reason;
        signal.throwIfAborted();
      };
      try {
        return await render({
          ...options,
          signal,
          abort,
          runProfiles,
          dispatchNodeWork,
          createFragmentDispatcher: createNativeMinimapFragmentDispatcher,
        });
      } finally {
        options.signal?.removeEventListener("abort", interrupted);
        signal.removeEventListener("abort", stop);
        await Promise.allSettled([...browsers].map(close));
        await Promise.allSettled([...nodeFlights]);
      }
    } finally {
      try {
        await pagePermit?.release();
      } finally {
        if (!options.execution) await execution.close();
      }
    }
  })();
  return pending
    .then((value) => {
      completed = true;
      return value;
    })
    .finally(() => {
      // Progress is execution telemetry, never part of cached visual output.
      // A diagnostic consumer must not replace the original result or error.
      try {
        options.onProgress?.({
          phase: "native-execution",
          completed,
          concurrency,
          wallMs: performance.now() - started,
          operations,
          profiles,
        });
      } catch {
        /* Observer only. */
      }
    });
}
