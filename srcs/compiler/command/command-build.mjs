/** One command, one immutable input tree. The resident host is reused only
 * under an identical runtime epoch; changed epochs get fresh imports. */
import { prepareSourceSafety } from "../source/verification/source-safety-preparation.mjs";
import { prepareBuildSources } from "../source/inputs/project-source-preparation.mjs";
import { patchVfileLocation } from "../../scripts/markdown/patch-vfile-location.mjs";
import { task, taskDiagnostic, taskLog, withTask } from "../../platform/task-progress.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { readFile, mkdir, symlink, rename, lstat, realpath, rm } from "node:fs/promises";
import { captureCommandInputs } from "./inputs/command-input-snapshot.mjs";
import { withCommandInputDiskAdmission } from "./inputs/command-input-disk-admission.mjs";
import { commandInputExclusions } from "./inputs/command-input-scope.mjs";
import { acquireBuildLock, commandOutputLockName } from "../../platform/build-lock.mjs";
import { acquireCommandInputLock } from "./inputs/command-acquisition-lock.mjs";
import { pinPendingCommandInputs } from "./inputs/command-pending-input-pins.mjs";
import { waitForCommandTurn } from "./command-request-admission.mjs";
import {
  loadProjectConfig,
  loadProjectSettings,
  registeredFramework,
} from "../../scripts/config-runtime.mjs";
import { digest } from "../storage/content-identity.mjs";
import { atomicWrite } from "../storage/store.mjs";
import { readAcquisitionManifest, acquisitionManifestRoot } from "./inputs/command-acquisition-record.mjs";
import { parseBuildOptions } from "../execution/build-options.mjs";
import { pinOutputCommandInputs } from "./inputs/command-output-input-pins.mjs";
import { deferMaintenance } from "../authoring/maintenance-task.mjs";
import { requestResourceMaintenance } from "../execution/resources/resource-queue.mjs";
import { inDiagnosticContext, finishWithCleanup } from "../execution/diagnostics.mjs";
import { indexPreparationSummary } from "../index/index-environment.mjs";
import { publishCommittedOutput, PublicationOwner } from "../publication/local-publication-pipeline.mjs";
import {
  isPrePublicationTarget,
  validatePublicationTarget,
} from "../publication/inputs/publication-committed-inputs.mjs";
import { activatePublicationMaintenance } from "../publication/delivery/publication-maintenance.mjs";
import { processHeapMb, threadpoolSize } from "../../scripts/config/hardware.mjs";
import { prepareHostIndexRuntime } from "../index/host-index-runtime-preparation.mjs";
import { readSymbolLock } from "../symbols/symbols-projects.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const beneath = (base, file) => file === base || file.startsWith(base + path.sep);
function internal(relative, label) {
  if (
    typeof relative !== "string" ||
    !relative ||
    path.isAbsolute(relative) ||
    relative.split(/[\\/]/u).some((p) => p === "..")
  )
    throw Error("command snapshot requires an internal " + label);
  return relative;
}
async function localSourcePaths(root) {
  const { projects } = await readSymbolLock(root, { hostRuntime: false });
  return [
    ...new Set(
      Object.values(projects)
        .filter((project) => project.kind === "local")
        .map((project) => project.root),
    ),
  ];
}
export async function runCommandBuild(argv, options = {}) {
  return withTask(
    {
      action: "准备并执行冻结构建",
      object: options.origin ?? root,
      capability: "opaque",
      reason: "证明/宿主装配为原子操作；文件捕获与编译由子任务计量",
    },
    (reporter) => runCommandBuildCore(argv, options, reporter),
  );
}
async function runCommandBuildCore(
  argv,
  {
    origin = root,
    context,
    signal,
    prepare,
    environment = process.env,
    onCaptured,
    waitForCompile,
    onCompile,
    onCompiled,
    nativePrepare = false,
    reuseWitness = true,
  } = {},
  reporter,
) {
  const started = performance.now();
  const commandEnvironment = { ...environment };
  commandEnvironment.UV_THREADPOOL_SIZE ??= String(threadpoolSize());
  const commandTimings = {};
  let missingProjects = 0;
  const preparation = async (name, label, action) => {
    const at = performance.now();
    try {
      return await withTask(
        {
          action: label,
          actionId: `command.prepare.${name}`,
          object: origin,
          capability: "opaque",
          reason: "此阶段没有统一的进度单位；内部子任务单独计量",
        },
        action,
      );
    } finally {
      commandTimings["prepare." + name] = performance.now() - at;
    }
  };
  let timedAt = started;
  const timed = (name) => {
    const now = performance.now();
    commandTimings[name] = now - timedAt;
    timedAt = now;
    const actions = {
      prepare: "核验冻结输入复用证明",
      inputWitness: "捕获或复用冻结输入",
      snapshotAcquisition: "装配冻结运行时与保护租约",
      snapshotPrepare: "等待编译器队列",
      queueWait: "启动冻结编译器",
      compiler: "核验并保存构建回执",
      receipt: "绑定常驻观测缓存",
      observerAdoption: "回收已退役输入快照",
      snapshotGc: "完成构建回执",
    };
    reporter?.current(origin, actions[name] ?? name);
  };
  const options = await inDiagnosticContext({ stage: "arguments" }, () => parseBuildOptions(argv)); // No IO on invalid arguments.
  const target = commandEnvironment.AIRI_PUBLICATION_REQUEST
    ? JSON.parse(commandEnvironment.AIRI_PUBLICATION_REQUEST)
    : undefined;
  if (commandEnvironment.AIRI_PUBLICATION_REQUEST) {
    validatePublicationTarget(target);
    if (options.candidateSymbolLock || (options.allowMissingContext && !options.preContextCompatibility))
      throw Error("本地调试编译选项不能用于发布");
    if (
      (options.commentReview === "preview" || options.semanticAdmission === "development") &&
      !isPrePublicationTarget(target)
    )
      throw Error("显式 PRE 编译选项须指定 PRE 发布入口");
  }
  // Configured transfers capture an admitted generation after its compiler and
  // output controls have settled. Network backpressure cannot hold renderer tasks.
  const publishAfterBuild = target?.kind === "configured";
  // A resident frozen host can overlap preparation and drain before replying.
  // One-shot/non-service commands retain their ordinary serial native stage.
  if (nativePrepare && context) options.nativePrepare = true;
  const publication =
    commandEnvironment.AIRI_PUBLICATION_REQUEST || commandEnvironment.AIRI_LOCAL_PUBLICATION_SIMULATION
      ? new PublicationOwner({ signal })
      : null;
  let ownedContext;
  if (publication && !context) {
    const { CommandBuildContext } = await import("./command-build-context.mjs");
    context = ownedContext = new CommandBuildContext();
  }
  // This configuration only selects the capture boundary. The compiler loads
  // configuration again from copied bytes; a raced path declaration is rejected.
  const storage = path.join(origin, ".cache/command-inputs");
  // Generated inputs (including version.local.json) belong to the writable
  // projection. Independent mount namespaces share only the snapshot store.
  const registered = Boolean(registeredFramework(origin)?.frameworkHead);
  const storageLock = path.join(storage, "command.lock");
  const releasePreparation = await acquireCommandInputLock(
    registered ? path.join(origin, ".site-preparation.lock") : storageLock,
    { signal },
  );
  let releaseStorage, predecessor;
  const lockStorage = async () => {
    if (registered) releaseStorage ??= await acquireCommandInputLock(storageLock, { signal });
  };
  const release = async () => {
    try {
      await releaseStorage?.();
    } finally {
      await releasePreparation();
    }
  };
  let child,
    result,
    receipt,
    receiptFile,
    releaseOutput,
    pendingPin,
    releaseRuntime,
    primaryFailure,
    cleanupFailure,
    privateReport,
    maintenanceNeeded = false,
    localComplete = false;
  try {
    // Version/public-input preparation belongs to the same serialized owner as
    // capture. A second coordinator must not advance the first command's stamp.
    // Dependency preparation belongs to the writable origin, before capture.
    // Frozen compiler inputs must never be patched in place.
    if (!options.verifyOnly) {
      const authoring = await preparation("authoring", "准备文档作者输入", async () =>
        (await import("../authoring/authoring-maintenance.mjs")).maintainAuthoring({
          root: origin,
          collections: options.collections,
          documents: options.documents,
        }),
      );
      for (const diagnostic of authoring.diagnostics) {
        taskLog(diagnostic);
        taskDiagnostic(diagnostic, { level: "warning" });
      }
      // Authoring may materialize a changed index recipe or move a document's
      // source binding. Prepare resources for that resulting selection.
      const indexProjects = await preparation("sources", "准备固定源码", () =>
        prepareBuildSources(origin, options, loadProjectSettings(origin), {
          signal,
          environment: commandEnvironment,
        }),
      );
      await preparation("sourceSafety", "核验来源脱敏输入", () =>
        prepareSourceSafety(origin, { signal, environment: commandEnvironment }),
      );
      await preparation("dependencyPatch", "准备本地构建依赖", () => patchVfileLocation(origin));
      // Even a prose-only selection can follow a logical-lock edit. Refresh
      // the existing host descriptor's binding without resolving unselected
      // producers; otherwise capture rejects its obsolete whole-lock digest.
      ({ missingProjects } = await preparation("indexRuntime", "装配宿主索引运行时", () =>
        prepareHostIndexRuntime(origin, {
          projects: indexProjects,
          signal,
          environment: commandEnvironment,
        }),
      ));
    }
    const prepared = await preparation("version", "准备发布版本", () => prepare?.());
    signal?.throwIfAborted();
    timed("prepare");
    const config = loadProjectSettings(origin),
      cacheRelative = internal(config.site.buildCacheDir, "cache path");
    const initialOutput = commandEnvironment.AIRI_COMPILER_OUTPUT_ROOT
      ? path.resolve(commandEnvironment.AIRI_COMPILER_OUTPUT_ROOT)
      : path.join(origin, internal(config.site.distRoot, "output path"));
    const stateFile = path.join(
      origin,
      cacheRelative,
      "compiler",
      digest(initialOutput).slice(0, 16),
      "state.json",
    );
    const lastSuccess = await readFile(path.join(initialOutput, ".command-build.json"), "utf8")
      .then(JSON.parse)
      .catch((e) => (e.code === "ENOENT" ? null : Promise.reject(e)));
    // The receipt names this output's stable runtime alias. On service
    // recovery, classify its inputs exactly as the producing host did.
    const runtimeRoot = (output) => path.join(storage, "runtime-" + digest(output).slice(0, 16));
    const witnessEnv = {
      ...commandEnvironment,
      AIRI_COMMAND_INPUT_ROOT: runtimeRoot(initialOutput),
      AIRI_COMMAND_CACHE_RELATIVE: cacheRelative,
    };
    const requestKey = context
      ? (await import("./command-build-context.mjs")).commandRequestKey(options, witnessEnv)
      : null;
    await lockStorage();
    let quickCapture,
      inputWitnessDiagnostics = prepared?.changed ? { skipped: "version-advanced" } : undefined;
    if (
      context &&
      reuseWitness &&
      // Version preparation wrote an input file. The previous capture cannot
      // match it, so proceed directly to ordinary authenticated acquisition.
      !prepared?.changed &&
      !lastSuccess?.qualityPending &&
      !options.force &&
      options.verify !== "full" &&
      !options.verifyOnly
    ) {
      const outputLock =
        initialOutput === path.join(origin, config.site.distRoot)
          ? path.join(origin, cacheRelative, "build.lock")
          : path.join(origin, cacheRelative, commandOutputLockName(initialOutput));
      // Holding command.lock while waiting for an output owner can block
      // that owner's runtime alias acquisition. Contention is only a fast-path
      // miss; ordinary capture continues before cancellable compiler admission.
      try {
        releaseOutput = await acquireBuildLock(outputLock);
      } catch (error) {
        if (error.code !== "BUILD_LOCK_HELD") throw error;
      }
      if (releaseOutput) {
        quickCapture = await context.tryReuse({
          options,
          inputWitness: prepared?.inputWitness,
          env: witnessEnv,
          output: initialOutput,
          stateFile,
          lastSuccess,
        });
        inputWitnessDiagnostics = context.lastReuseDiagnostics;
        if (!quickCapture) {
          await releaseOutput();
          releaseOutput = null;
        }
      }
    }
    timed("inputWitness");
    const paths = [
      "project.yaml",
      "symbols.lock.json",
      "symbols.acceptance.json",
      "README.md",
      "Makefile",
      "config",
      "docs",
      "assets",
      "srcs",
      "make",
      ".codex",
      "licenses",
    ];
    for (const name of [
      config.site.srcRoot,
      config.site.assets.dir,
      ...(config.counts?.roots ?? []),
      ...(config.counts?.excluded ?? []).filter((p) => p !== "PROJECTS"),
      ...(options.verifyOnly || quickCapture ? [] : await localSourcePaths(origin)),
    ]) {
      internal(name, "input path");
      if (!paths.some((base) => beneath(path.join(origin, base), path.join(origin, name)))) paths.push(name);
    }
    if (commandEnvironment.AIRI_COMPILER_SOURCE_ROOT) {
      const override = path.resolve(commandEnvironment.AIRI_COMPILER_SOURCE_ROOT);
      if (!beneath(origin, override) || override === origin)
        throw Error("source override is outside the frozen command origin");
      const relative = path.relative(origin, override);
      if (!paths.some((base) => beneath(path.join(origin, base), override))) paths.push(relative);
    }
    let capture,
      reusedSnapshot = false;
    if (quickCapture) {
      capture = quickCapture;
    } else if (argv.includes("--verify-only")) {
      // Validate the artifact against the inputs that produced it, not the next
      // live document revision. This is not permission to skip output checks.
      const output = commandEnvironment.AIRI_COMPILER_OUTPUT_ROOT
        ? path.resolve(commandEnvironment.AIRI_COMPILER_OUTPUT_ROOT)
        : path.join(origin, internal(config.site.distRoot, "output path"));
      const r = JSON.parse(await readFile(path.join(output, ".command-build.json"), "utf8"));
      const s = JSON.parse(
        await readFile(
          path.join(origin, cacheRelative, "compiler", digest(output).slice(0, 16), "state.json"),
          "utf8",
        ),
      );
      if (
        r.abi !== "command-build/1" ||
        r.origin !== origin ||
        r.output !== output ||
        r.compilerExit !== 0 ||
        !r.generation ||
        r.generation !== s.generation ||
        !beneath(storage, path.dirname(r.manifest ?? ""))
      )
        throw Error("no matching frozen input proof for artifact verification");
      const m = JSON.parse(await readFile(r.manifest, "utf8"));
      if (m.abi !== "command-input-snapshot/1" || m.identity !== r.snapshot || m.origin !== origin)
        throw Error("artifact frozen input proof does not match");
      capture = {
        root: path.dirname(r.manifest),
        origin,
        identity: m.identity,
        manifest: m,
        manifestPath: r.manifest,
        acquisitionMs: 0,
      };
      reusedSnapshot = true;
    } else {
      let previous;
      try {
        previous = readAcquisitionManifest(path.join(storage, "last-acquisition.json"), { root: origin });
      } catch (error) {
        if (
          !["ENOENT", "ENOTDIR", "INVALID_ACQUISITION_PROOF"].includes(error.code) &&
          !(error instanceof SyntaxError)
        )
          throw error;
        previous = null;
      }
      let previousRoot =
        acquisitionManifestRoot(previous) ??
        (await realpath(path.join(storage, "current")).catch((e) =>
          e.code === "ENOENT" ? undefined : Promise.reject(e),
        ));
      if (
        !previous?.identity ||
        (previousRoot &&
          !path.basename(previousRoot).startsWith("snapshot-" + previous.identity.slice(0, 20) + "-"))
      )
        previousRoot = undefined;
      const excludedPaths = commandInputExclusions(config);
      if (registered) {
        // Keep the entire predecessor closure alive during private staging.
        if (previousRoot)
          predecessor = await pinPendingCommandInputs({
            root: origin,
            directory: storage,
            capture: {
              identity: previous.identity,
              manifestPath: path.join(previousRoot, "command-inputs.json"),
            },
          });
        await releaseStorage();
        releaseStorage = undefined;
      }
      capture = await withTask("捕获冻结输入", (progress) =>
        withCommandInputDiskAdmission(
          { origin, storage, cacheRelative, disk: config.site.disk },
          (admitWrite) =>
            captureCommandInputs({
              root: origin,
              directory: storage,
              paths,
              previousManifest: previous,
              previousRoot,
              verify: options.force ? "full" : options.verify,
              retainOriginInventory: Boolean(context && !ownedContext),
              excludedPaths,
              admitWrite,
              beforeCommit: lockStorage,
              onProgress: (event) => progress.update(event),
            }),
        ),
      );
    }
    // Whole-tree reuse has no rename. Rejoin before moving the head or pins.
    await lockStorage();
    timed("snapshotAcquisition");
    // A validated no-op proves the live configuration is the same frozen input;
    // avoid parsing its YAML graph again just to write a reused-generation receipt.
    // Version observation may accept an immutable capture before live writes.
    // Publication/configuration must come from that same accepted generation.
    const frozenConfigAt = performance.now(),
      frozenConfig = loadProjectConfig(capture.root);
    commandTimings["snapshotPrepare.config"] = performance.now() - frozenConfigAt;
    // Python may import during finish, after the runtime alias points at a
    // newer capture. Its executable/import root must name this physical tree.
    if (publication)
      publication.workerFile = path.join(capture.root, "srcs/ops/local_publication_pipeline.py");
    for (const name of [
      frozenConfig.site.srcRoot,
      frozenConfig.site.assets.dir,
      ...(options.verifyOnly || quickCapture ? [] : await localSourcePaths(capture.root)),
    ])
      if (
        !paths.some((base) =>
          beneath(path.join(origin, base), path.join(origin, internal(name, "input path"))),
        )
      )
        throw Error("input path declaration changed during acquisition; retry");
    if (frozenConfig.site.buildCacheDir !== cacheRelative)
      throw Error("cache declaration changed during acquisition; retry");
    // Mutable derived cache and Git object stores are not source overlays.
    // Source bindings read exact locked Git objects. Local resources were copied.
    const attachDerived = async (relative) => {
      const destination = path.join(capture.root, relative);
      if (await lstat(destination).catch((e) => (e.code === "ENOENT" ? null : Promise.reject(e)))) return;
      await mkdir(path.dirname(destination), { recursive: true });
      await symlink(path.join(origin, relative), destination, "dir").catch((e) => {
        if (e.code !== "EEXIST") throw e;
      });
    };
    await attachDerived(cacheRelative);
    // Provisioning a previously absent project store does not change frozen
    // authored inputs. Reattach that derived view on reuse too; preserve every
    // existing binding so active imports/readers are never retargeted.
    if (
      await lstat(path.join(origin, "PROJECTS")).catch((e) =>
        e.code === "ENOENT" ? null : Promise.reject(e),
      )
    )
      await attachDerived("PROJECTS");
    // Acquisition's latest-tree pointer is independent of the resident host's
    // stable module URL. A new queued capture must not retarget active imports.
    const latest = path.join(storage, "current"),
      pending = path.join(storage, "current-" + process.pid);
    if (!capture.reusedTree) {
      await symlink(capture.root, pending, "dir");
      await rename(pending, latest);
    }
    if (!reusedSnapshot && !capture.reusedTree)
      await atomicWrite(
        path.join(storage, "last-acquisition.json"),
        JSON.stringify({
          abi: "command-input-acquisition-reference/2",
          origin,
          identity: capture.identity,
          manifest: path.relative(storage, capture.manifestPath).split(path.sep).join("/"),
          sha256: capture.manifestFileDigest,
        }) + "\n",
      );
    const pendingPinAt = performance.now();
    pendingPin = await pinPendingCommandInputs({ root: origin, directory: storage, capture });
    await predecessor?.release();
    predecessor = null;
    commandTimings["snapshotPrepare.pin"] = performance.now() - pendingPinAt;
    if (publication) {
      // Retention is independent of producer locks. Later successful builds
      // may replace output pins while this Python generation still imports.
      publication.retainInputs(pendingPin);
      pendingPin = null;
    }
    maintenanceNeeded = !quickCapture && !reusedSnapshot;
    // Pending/output pins are durable before acquisition ownership is released.
    // Snapshot retirement belongs to the bounded maintenance worker.
    taskLog(
      `[compiler:snapshot] ${capture.identity} ${capture.manifest.files.length} files ${(capture.acquisitionMs / 1000).toFixed(3)}s${reusedSnapshot ? " (artifact-bound verification)" : ""}; live writes belong to the next command`,
    );
    const output = commandEnvironment.AIRI_COMPILER_OUTPUT_ROOT
      ? path.resolve(commandEnvironment.AIRI_COMPILER_OUTPUT_ROOT)
      : path.join(origin, internal(frozenConfig.site.distRoot, "output path"));
    // The frozen source path enters document cache keys and cached plans. Name
    // it by output, not coordinator pid: a new service process must reuse the
    // same documents. The output's producer lock already serializes its users.
    const current = runtimeRoot(output);
    const env = {
      ...commandEnvironment,
      // An execution hint only. Every actual collection still checks its
      // receipt and obtains a lease, even if a previously valid input vanished.
      AIRI_COMMAND_INDEX_MISSES: String(missingProjects),
      AIRI_COMMAND_SEMANTIC_ADMISSION: options.semanticAdmission,
      AIRI_COMMAND_INPUT_SNAPSHOT: capture.identity,
      ...(requestKey ? { AIRI_COMMAND_BUILD_REQUEST_KEY: requestKey } : {}),
      AIRI_COMMAND_ORIGIN: origin,
      AIRI_COMMAND_INPUT_ROOT: current,
      AIRI_COMMAND_CACHE_RELATIVE: cacheRelative,
      AIRI_COMPILER_DIAGNOSTIC_DIR:
        commandEnvironment.AIRI_COMPILER_DIAGNOSTIC_DIR ??
        path.join(origin, "srcs/.cache/diagnostics/compiler"),
      AIRI_COMMAND_INPUT_MANIFEST: capture.manifestPath,
      AIRI_COMPILER_OUTPUT_ROOT: output,
      AIRI_COMPILER_LOCK_PATH:
        output === path.join(origin, frozenConfig.site.distRoot)
          ? path.join(origin, cacheRelative, "build.lock")
          : path.join(origin, cacheRelative, commandOutputLockName(output)),
    };
    if (publishAfterBuild) delete env.AIRI_PUBLICATION_REQUEST;
    // Resolve source/symbol overrides to frozen paths, not the live origin.
    for (const key of ["AIRI_COMPILER_SOURCE_ROOT", "AIRI_COMPILER_SYMBOL_ROOT"])
      if (env[key]) {
        const absolute = path.resolve(env[key]);
        if (!beneath(origin, absolute)) throw Error(key + " escapes frozen inputs");
        env[key] = path.join(current, path.relative(origin, absolute));
      }
    timed("snapshotPrepare");
    // Accepted input bytes and their GC pin exist before entering the compiler
    // queue. Later acquisitions may update `latest`, never this request's root.
    await release();
    onCaptured?.();
    await waitForCommandTurn(waitForCompile?.(), signal);
    signal?.throwIfAborted();
    releaseRuntime = await acquireCommandInputLock(current + ".lock", { signal });
    signal?.throwIfAborted();
    const releaseAlias = await acquireCommandInputLock(path.join(storage, "command.lock"), { signal });
    try {
      const alias = await lstat(current).catch((error) =>
        error.code === "ENOENT" ? null : Promise.reject(error),
      );
      if (alias && !alias.isSymbolicLink())
        throw Error("compiler runtime input alias is not an owned symlink");
      if (
        (await realpath(current).catch((error) =>
          error.code === "ENOENT" ? null : Promise.reject(error),
        )) !== capture.root
      ) {
        const next = current + "-next";
        await symlink(capture.root, next, "dir");
        await rename(next, current);
      }
    } finally {
      await releaseAlias();
    }
    onCompile?.();
    timed("queueWait");
    if (quickCapture) {
      result = { code: 0, signal: null, buildResult: {} };
      taskLog(
        `[compiler] no-op ${(performance.now() - started).toFixed(0)}ms; frozen inputs and committed outputs reused`,
      );
      await context
        .writeReport(env.AIRI_COMPILER_REPORT, {
          generation: lastSuccess.generation,
          committed: true,
          indexPreparation: lastSuccess.indexPreparation,
          counters: { rendered: 0, inputReads: 0, inputBytes: 0, semanticRequests: 0, commandProofHit: 1 },
          timings: { total: performance.now() - started },
        })
        .catch((error) =>
          deferMaintenance(storage, "performance-report", error, { generation: lastSuccess.generation }),
        );
    } else if (context) {
      result = await withTask(
        {
          action: "执行冻结编译宿主",
          object: current,
          capability: "opaque",
          reason: "模块初始化未提供内部计数；加载后由编译子任务汇报",
        },
        () => context.compile({ capture, env, options, current, frozenConfig, signal, publication }),
      );
    } else {
      // The one-shot compiler returns the same small transfer result through
      // its existing report channel; no separate publisher runs after it.
      if (
        !env.AIRI_COMPILER_REPORT &&
        (env.AIRI_PUBLICATION_REQUEST || env.AIRI_LOCAL_PUBLICATION_SIMULATION)
      ) {
        privateReport = path.join(storage, "runs", Date.now() + "-" + process.pid + "-compiler.json");
        env.AIRI_COMPILER_REPORT = privateReport;
      }
      // Give the one-shot compiler the same hardware-derived ceiling as the resident host.
      const args = [
        ...(/--max[-_]old[-_]space[-_]size(?:[-_]percentage)?(?:=|\s)/u.test(env.NODE_OPTIONS ?? "")
          ? []
          : [`--max-old-space-size=${processHeapMb()}`]),
        "--preserve-symlinks",
        "--preserve-symlinks-main",
        "--import",
        path.join(current, "srcs/compiler/frozen-package-imports.mjs"),
        path.join(current, "srcs/compiler/cli.mjs"),
        ...argv,
      ];
      const processObservation = task({
        action: "执行冻结编译器",
        object: current,
        capability: "opaque",
        reason: "模块初始化无内部计数；加载后由编译子任务汇报",
      });
      child = spawn(process.execPath, args, {
        cwd: path.join(current, "srcs"),
        env: { ...env, DOCS_TASK_PARENT: processObservation.id },
        stdio: "inherit",
      });
      const forward = (signal) => child.kill(signal);
      const int = () => forward("SIGINT"),
        term = () => forward("SIGTERM");
      process.once("SIGINT", int);
      process.once("SIGTERM", term);
      try {
        result = await new Promise((resolve, reject) => {
          child.once("error", reject);
          child.once("exit", (code, signal) => resolve({ code, signal }));
        });
      } finally {
        processObservation.end(result?.code === 0 ? "success" : "failed");
        process.removeListener("SIGINT", int);
        process.removeListener("SIGTERM", term);
      }
      if (result?.code === 0 && (env.AIRI_PUBLICATION_REQUEST || env.AIRI_LOCAL_PUBLICATION_SIMULATION))
        result.buildResult = JSON.parse(await readFile(env.AIRI_COMPILER_REPORT, "utf8"));
    }
    timed("compiler");
    // The host released its producer lease before replying. Own the output
    // controls while adopting that generation, including publication handoff.
    releaseOutput ??= await acquireCommandInputLock(env.AIRI_COMPILER_LOCK_PATH, { signal });
    const state = quickCapture
      ? { generation: lastSuccess.generation }
      : await readFile(
          path.join(origin, cacheRelative, "compiler", digest(output).slice(0, 16), "state.json"),
          "utf8",
        )
          .then(JSON.parse)
          .catch((e) => (e.code === "ENOENT" ? null : Promise.reject(e)));
    // A warm compiler can keep the accepted manifest directory while a new
    // acquisition has identical bytes in another immutable directory. Derived
    // producers must consume the manifest actually pinned by the output.
    const committedInputs = state?.commandInputs;
    if (
      result.code === 0 &&
      result.buildResult?.generation &&
      state?.generation !== result.buildResult.generation
    )
      throw Error("Committed output changed before command control adoption");
    if (
      result.code === 0 &&
      committedInputs &&
      (committedInputs.snapshot !== capture.identity ||
        committedInputs.origin !== origin ||
        committedInputs.output !== output)
    )
      throw Error("Committed output differs from the captured command inputs");
    receipt = {
      abi: "command-build/1",
      snapshot: capture.identity,
      manifest: committedInputs?.manifest ?? capture.manifestPath,
      origin,
      generation: state?.generation ?? null,
      ...(options.documents?.length
        ? {
            documentScope: {
              schema: "DocumentBuildScope/1",
              documents: options.documents,
              collections: options.collections,
              publication: "requires-explicit-document-batch",
            },
          }
        : state?.documentScope
          ? { documentScope: state.documentScope }
          : {}),
      semanticAdmission: options.semanticAdmission ?? "locked",
      indexPreparation: quickCapture
        ? lastSuccess.indexPreparation
        : indexPreparationSummary(
            result.buildResult?.gates ??
              Object.fromEntries(Object.entries(state?.collections ?? {}).map(([id, c]) => [id, c.gates])),
          ),
      committed: result.code === 0,
      publicationDigest: await readFile(path.join(output, ".publication.json"))
        .then(digest)
        .catch((error) => (error.code === "ENOENT" ? null : Promise.reject(error))),
      acquisitionMs: capture.acquisitionMs,
      acquisitionTimings: capture.acquisitionTimings,
      inputObservation: capture.inputObservation,
      requestedAt: capture.requestedAt ?? capture.manifest.requestedAt,
      reusedSnapshot,
      reusedTree: Boolean(capture.reusedTree),
      totalMs: performance.now() - started,
      qualityPending: result.buildResult?.qualityPending ?? false,
      ...(result.buildResult?.publicationTransfer
        ? { publicationTransfer: result.buildResult.publicationTransfer }
        : {}),
      compilerExit: result.code,
      signal: result.signal,
      argv,
      output,
      completedAt: new Date().toISOString(),
      requestKey,
    };
    receiptFile = path.join(storage, "runs", Date.now() + "-" + process.pid + ".json");
    receipt.commandReceipt = path.basename(receiptFile);
    // An unchanged command issues its run report privately. Its existing
    // public controls already authenticate this exact output and frozen input.
    const writeControls =
      (!quickCapture && !reusedSnapshot) || !lastSuccess?.commandReceipt || !lastSuccess?.stampSha256;
    if (result.code === 0 && writeControls) {
      const stampFile = path.join(output, ".build-stamp.json");
      const prior = await readFile(stampFile, "utf8")
        .then(JSON.parse)
        .catch((error) => (error.code === "ENOENT" ? {} : Promise.reject(error)));
      const build = {
        fp: "snapshot:" + receipt.snapshot,
        snapshot: receipt.snapshot,
        generation: receipt.generation,
        args: argv.join(" "),
        receipt: ".command-build.json",
      };
      if (
        prior.v !== 3 ||
        prior.started !== undefined ||
        Object.entries(build).some(([key, value]) => prior.build?.[key] !== value)
      )
        await atomicWrite(
          stampFile,
          JSON.stringify({
            ...prior,
            v: 3,
            roots: prior.roots ?? {},
            started: undefined,
            build: { ...build, at: Date.now() / 1000 },
          }) + "\n",
        );
      const stampBytes = await readFile(stampFile);
      receipt.stampSha256 = digest(stampBytes);
      receipt.buildStamp = stampBytes.toString("utf8");
    }
    const receiptBytes = JSON.stringify(receipt, null, 2) + "\n";
    // Derived producers consume the same privately issued bytes as the public
    // control. Issue the proof before exposing the new public receipt.
    await atomicWrite(receiptFile, receiptBytes);
    taskLog(`[compiler:snapshot-receipt] ${receiptFile}`);
    if (result.code !== 0) throw Error("frozen compiler failed " + (result.signal ?? result.code));
    if (writeControls) await atomicWrite(path.join(output, ".command-build.json"), receiptBytes);
    // Other owned output roots remain independently verifiable after this build.
    if (writeControls) await pinOutputCommandInputs({ root: origin, directory: storage, receipt });
    if (quickCapture || publishAfterBuild)
      await publishCommittedOutput({
        root: origin,
        outputRoot: output,
        stateFile,
        environment: commandEnvironment,
        signal,
        transport: publication ? (operation, payload) => publication.request(operation, payload) : undefined,
      });
    timed("receipt");
    if (context && !quickCapture && !reusedSnapshot)
      await context
        .adopt({
          capture,
          receipt,
          options,
          env: { ...witnessEnv, AIRI_COMMAND_INPUT_ROOT: current },
          output,
          stateFile,
          result: result.buildResult,
        })
        .catch((error) =>
          deferMaintenance(storage, "observer-adoption", error, { generation: receipt.generation }),
        );
    timed("observerAdoption");
    if (maintenanceNeeded) {
      await requestResourceMaintenance(origin).catch((error) =>
        deferMaintenance(storage, "snapshot-cleanup-admission", error, { generation: receipt.generation }),
      );
      maintenanceNeeded = false;
    }
    timed("maintenanceAdmission");
    commandTimings.total = performance.now() - started;
    if (env.AIRI_COMPILER_REPORT)
      try {
        const report = JSON.parse(await readFile(env.AIRI_COMPILER_REPORT, "utf8"));
        await atomicWrite(
          env.AIRI_COMPILER_REPORT,
          JSON.stringify({
            ...report,
            commandTimings,
            acquisitionTimings: capture.acquisitionTimings,
            inputObservation: capture.inputObservation,
            inputWitnessDiagnostics,
            versionObservation: prepared?.inputObservation,
          }),
        );
      } catch (error) {
        await deferMaintenance(storage, "performance-report", error, { generation: receipt.generation });
      }
    localComplete = true;
  } catch (error) {
    primaryFailure = error;
    if (result?.code === 0) error.committed = true;
    throw error;
  } finally {
    const cleanups = [
      () => predecessor?.release(),
      () => pendingPin?.release(),
      () => releaseRuntime?.(),
      () => releaseOutput?.(),
      release,
      () =>
        !publication && result?.buildResult?.publicationTransfer?.maintenance
          ? activatePublicationMaintenance(result.buildResult.publicationTransfer.maintenance).catch(
              (error) => deferMaintenance(storage, "publication-retirement-start", error, { origin }),
            )
          : undefined,
      () => (privateReport ? rm(privateReport, { force: true }) : undefined),
      () =>
        maintenanceNeeded
          ? requestResourceMaintenance(origin).catch((error) =>
              deferMaintenance(storage, "snapshot-cleanup-admission", error),
            )
          : undefined,
      () => ownedContext?.close(),
      () => (!localComplete ? publication?.abort() : undefined),
    ];
    await finishWithCleanup(primaryFailure, cleanups, {
      onFailure:
        result?.code === 0
          ? async (error) => {
              cleanupFailure = error;
              await deferMaintenance(storage, "command-release", error);
            }
          : undefined,
    });
  }
  if (cleanupFailure) {
    await publication?.abort();
    cleanupFailure.committed = true;
    throw cleanupFailure;
  }
  // All local controls, observer adoption and cleanup have settled. The next
  // compiler may now acquire its own locks. The live publisher owns either
  // durable pins or a frozen receipt and its shared renderer reader lease.
  const transferStarted = performance.now();
  try {
    onCompiled?.();
    const publicationTransfer = await inDiagnosticContext(
      {
        stage: "publication",
        code: "PUBLICATION_FAILED",
        hint: "本地产物已提交。检查目标和失败对象，恢复连接或配置后按原范围重试发布。保留已有传输回执供重用。",
      },
      () => publication?.finish(),
    );
    if (publicationTransfer) {
      receipt.publicationTransfer = publicationTransfer;
      receipt.totalMs = performance.now() - started;
      receipt.completedAt = new Date().toISOString();
      commandTimings.publication = performance.now() - transferStarted;
      commandTimings.total = performance.now() - started;
      // The issued command record must remain byte-identical to its public
      // local receipt. Completion is separate evidence, never build authority.
      await atomicWrite(
        path.join(storage, "publication-results", receipt.commandReceipt),
        JSON.stringify({
          abi: "command-publication-result/1",
          commandReceipt: receipt.commandReceipt,
          generation: receipt.generation,
          snapshot: receipt.snapshot,
          publicationTransfer,
          completedAt: receipt.completedAt,
          totalMs: receipt.totalMs,
        }) + "\n",
      );
      const reportFile = commandEnvironment.AIRI_COMPILER_REPORT;
      if (reportFile) {
        try {
          const report = JSON.parse(await readFile(reportFile, "utf8"));
          if (report.generation === receipt.generation)
            await atomicWrite(reportFile, JSON.stringify({ ...report, publicationTransfer, commandTimings }));
        } catch (error) {
          await deferMaintenance(storage, "performance-report", error, { generation: receipt.generation });
        }
      }
      if (publicationTransfer.maintenance)
        await activatePublicationMaintenance(publicationTransfer.maintenance).catch((error) =>
          deferMaintenance(storage, "publication-retirement-start", error, { origin }),
        );
    }
    return receipt;
  } catch (error) {
    error.committed = true;
    throw error;
  } finally {
    await publication?.abort();
  }
}
