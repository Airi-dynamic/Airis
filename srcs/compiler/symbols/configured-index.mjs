/** Indexes are disposable outputs of a frozen source/configuration request.
 * Reuse local results; reconstruct missing data with the existing collectors. */
import path from "node:path";
import {
  collectionLanes,
  collectionResources,
  collectorHeapFlags,
} from "../execution/resources/project-resource-budget.mjs";
import { captureExecutionResources } from "../execution/workers/capture-task-scheduler.mjs";
import { captureProjectCollection } from "../execution/workers/build-capture-scheduler.mjs";
import { readFile, rm } from "node:fs/promises";
import { projectRequestKey } from "./symbols-contract.mjs";
import { ensureConfiguredProjectSources } from "../source/inputs/project-source-preparation.mjs";

/** Each project's collection runs in its own process. In-process collectors of
 * one build shared a single JS main thread for replay, normalization and
 * packing, so concurrently collected projects ran one core at a time. */
const collectors = new Set();
let collectorsHooked = false;
// Builds without a document task graph share a bounded set of child slots.
// A resident compiler may get a different lease on the next invocation.
let activeCollectors = 0;
const collectorQueue = [];
async function collectorSlot(plan) {
  if (activeCollectors < collectionLanes(plan)) activeCollectors++;
  else await new Promise((resolve) => collectorQueue.push(resolve));
  return () => {
    const next = collectorQueue.shift();
    if (next) next();
    else activeCollectors--;
  };
}
async function collectInChild({ root, cache, id, project, refreshAdapters }) {
  const [
    { spawn },
    os,
    { mkdtemp, writeFile },
    { fileURLToPath },
    { compilerResources },
    progress,
    diagnostics,
  ] = await Promise.all([
    import("node:child_process"),
    import("node:os"),
    import("node:fs/promises"),
    import("node:url"),
    import("../execution/execution-access.mjs"),
    import("../../platform/task-progress.mjs"),
    import("../execution/diagnostics.mjs"),
  ]);
  const scope = progress.progressContext(),
    relay = scope.sink ?? progress.emitProgress,
    lease = captureExecutionResources(),
    available = compilerResources(),
    plan = lease ?? collectionResources(available);
  const release = lease ? undefined : await collectorSlot(available);
  let temporary;
  try {
    temporary = await mkdtemp(path.join(os.tmpdir(), "airi-configured-index-"));
    const requestFile = path.join(temporary, "request.json"),
      resultFile = path.join(temporary, "result.json");
    await writeFile(
      requestFile,
      JSON.stringify({
        root,
        cache,
        id,
        project,
        refreshAdapters,
        parent: scope.parent ?? process.env.DOCS_TASK_PARENT,
      }),
    );
    // The in-process collector ran under the compiler's default heap. Large
    // replays keep their bytes in Buffers; a bounded heap still fails fast.
    const heapMiB = Math.min(8192, Math.max(4096, Math.floor(plan.memoryBytes / 16 / 2 ** 20)));
    const env = {
      ...process.env,
      AIRI_COMPILER_RESOURCES: JSON.stringify(plan),
      GOMAXPROCS: process.env.GOMAXPROCS ?? String(plan.workers),
      CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS ?? String(plan.workers),
      UV_THREADPOOL_SIZE: String(Math.min(1024, Math.max(4, plan.io))),
      NODE_OPTIONS: [
        (process.env.NODE_OPTIONS ?? "").replace(/--max-old-space-size(?:=|\s+)\d+/u, "").trim(),
        `--max-old-space-size=${heapMiB}`,
      ]
        .filter(Boolean)
        .join(" "),
    };
    // Child stdout goes to stderr: a persistent compiler may own its stdout.
    const child = spawn(
      process.execPath,
      [
        ...collectorHeapFlags(plan),
        fileURLToPath(new URL("./configured-index-child.mjs", import.meta.url)),
        requestFile,
        resultFile,
      ],
      { env, stdio: ["ignore", 2, "inherit", "pipe"] },
    );
    collectors.add(child);
    if (collectors.size === 1 && !collectorsHooked) {
      collectorsHooked = true;
      process.once("exit", () => {
        for (const running of collectors) running.kill("SIGTERM");
      });
    }
    let buffered = "";
    child.stdio[3].setEncoding("utf8");
    child.stdio[3].on("data", (text) => {
      buffered += text;
      let end;
      while ((end = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 1);
        try {
          relay(JSON.parse(line));
        } catch {
          /* Observation only. */
        }
      }
    });
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (status, signal) => resolve(signal ?? status));
    }).finally(() => collectors.delete(child));
    let result;
    try {
      result = JSON.parse(await readFile(resultFile, "utf8"));
    } catch {
      throw Error(
        `${id}: isolated collection exited (${code}) without a result; see child diagnostic report`,
      );
    }
    if (result.error) throw diagnostics.deserializeError(result.error);
    return result.value;
  } finally {
    release?.();
    if (temporary) await rm(temporary, { recursive: true, force: true });
  }
}

export function missingIndexInput(error) {
  return (
    ["ENOENT", "ENOTDIR"].includes(error?.code) ||
    /missing\/corrupt (?:navigation object|prebuilt navigation receipt)|missing CAS object|frozen snapshot is missing|frozen source .* is missing|exact prebuilt index is missing|not a valid object name|bad object|unknown revision|invalid object name|Needed a single revision/iu.test(
      error?.message ?? "",
    )
  );
}

async function readConfiguredReceipt(cache, id, request, { strict = false } = {}) {
  const file = path.join(cache, "receipts", request + ".json");
  try {
    const receipt = JSON.parse(await readFile(file, "utf8"));
    if (
      receipt?.version === 1 &&
      receipt.project === id &&
      receipt.request === request &&
      /^[a-f0-9]{64}$/u.test(receipt.index ?? "")
    )
      return receipt;
    if (strict) throw Error(`${id}: invalid exact configured index receipt`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

/** Read-only preflight follows the ordinary configured build's exact receipt.
 * It never synchronizes sources, recollects, promotes, or enters development. */
export async function loadExistingConfiguredIndex({ cache, id, project, full = true }, { load } = {}) {
  if (typeof full !== "boolean") throw Error("configured preflight full must be boolean");
  const request = projectRequestKey(id, project);
  const receipt = await readConfiguredReceipt(cache, id, request, { strict: true });
  const index = receipt?.index ?? project.index;
  if (!/^[a-f0-9]{64}$/u.test(index ?? ""))
    throw Error(`${id}: exact configured index is missing; build or collect it before read-only preflight`);
  load ??= (await import("./reader/symbols-consumer.mjs")).loadPrebuiltProject;
  return load(cache, id, { ...project, index }, { development: false, full, evidenceFull: true });
}

export function configuredIndexImplementationMatcher(configuration) {
  let implementation;
  return (receipt) => {
    // An exact promoted root or an older receipt without an implementation
    // fingerprint keeps its existing locked identity. Local collector receipts
    // use the semantic projection, separate from browser packing and display.
    if (receipt?.scopeImplementation == null) return true;
    implementation ??= import("./acceptance/symbols-prebuild.mjs").then(({ projectionImplementation }) =>
      projectionImplementation(configuration),
    );
    return implementation.then((value) => receipt.scopeImplementation === value);
  };
}

export async function prepareConfiguredIndex({
  root,
  cache,
  id,
  project,
  required = [],
  citations = [],
  retry = false,
  evidenceFull = true,
}) {
  const { loadPrebuiltProject } = await import("./reader/symbols-consumer.mjs");
  const request = projectRequestKey(id, project),
    matchesImplementation = configuredIndexImplementationMatcher(project.configuration);
  const ready = (value, result) => ({
    ...value,
    gate: {
      policy: "configured-index/1",
      project: id,
      request,
      state: "ready",
      root: value.ref.hash,
      ...result,
    },
  });
  const load = async (index) => {
    const value = await loadPrebuiltProject(
      cache,
      id,
      { ...project, index },
      { development: false, full: false, evidenceFull },
    );
    const delivered = await (
      await import("../navigation/inputs/navigation-source-delivery.mjs")
    ).deliverFrozenSources(cache, value, required, { citations });
    // Ordinary first delivery already authenticates the complete graph in its
    // parallel inventory and record-pack consumers. Only explicit full checks
    // or a bounded missing-input repair need an upfront closure here.
    if (evidenceFull) {
      const { NavigationGraph } = await import("./symbols-graph.mjs");
      const graph = new NavigationGraph(cache);
      try {
        await graph.closure(delivered.ref);
      } catch (error) {
        if (!/missing\/corrupt navigation object [a-f0-9]{64}/iu.test(error?.message ?? "")) throw error;
        // Completed partition proofs own immutable bytes, not the continued
        // presence of loose CAS files. Read every edge again while restoring
        // actual missing payloads; an unavailable object still reaches the
        // existing collector repair below. Published-pack recovery remains in
        // the graph's original reader and can satisfy these same reads.
        const { withOwnedNavigationRecovery } = await import("../navigation/navigation-partition-memo.mjs");
        await withOwnedNavigationRecovery(graph, () => graph.closure(delivered.ref));
      }
    }
    return delivered;
  };
  let damaged = false;
  // A complete locally generated result takes precedence over a locked root hint.
  const reuse = async (receipt) => {
    const index = receipt?.index ?? project.index;
    if (!index || !(await matchesImplementation(receipt))) return;
    try {
      return ready(await load(index), { reused: true });
    } catch (error) {
      if (!missingIndexInput(error)) throw error;
      damaged = true;
    }
  };
  if (!retry) {
    const current = await reuse(await readConfiguredReceipt(cache, id, request));
    if (current) return current;
    // Recover immutable indexes from other worktrees with the same input identity.
    const { frozenCommandOrigin } = await import("../command/inputs/command-input-origin.mjs");
    const { primaryRepository } = await import("../space/space-config.mjs");
    const { loadProjectSettings } = await import("../../scripts/config-runtime.mjs");
    const { importWorktreeIndex, importSiblingWorktreeIndex } =
      await import("../storage/dependencies/worktree-index-reuse.mjs");
    const origin = (await frozenCommandOrigin(root)) ?? root,
      primary = primaryRepository(origin),
      cacheRelative = loadProjectSettings(root).site.buildCacheDir;
    if (
      (primary !== origin &&
        (await importWorktreeIndex(cache, path.join(primary, cacheRelative, "symbols"), id, project, {
          acceptReceipt: matchesImplementation,
        }))) ||
      (await importSiblingWorktreeIndex({
        origin,
        primary,
        cache,
        cacheRelative,
        id,
        project,
        acceptReceipt: matchesImplementation,
      }))
    ) {
      const restored = await reuse(await readConfiguredReceipt(cache, id, request));
      if (restored) return restored;
    }
  }
  // A completed receipt whose payload disappeared must not win the collector's
  // whole-index fast path. Lower-level source and query caches remain reusable.
  if (retry || damaged) await rm(path.join(cache, "receipts", request + ".json"), { force: true });
  const collected = await captureProjectCollection(project, async () => {
    await ensureConfiguredProjectSources(root, id, project);
    return collectInChild({
      root,
      cache,
      id,
      project,
      // A new request can still use completed provider contexts. Bypass their
      // caches only when explicitly retrying or repairing missing payloads.
      refreshAdapters: retry || damaged,
    });
  });
  return ready(await load(collected.index), { repaired: true });
}
