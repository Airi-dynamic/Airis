/** Index admission freezes execution code and declared input bytes before any
 * compiler runs or waits for the index lease. This does not accept a release. */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile, mkdir, lstat, symlink, realpath, stat } from "node:fs/promises";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { validateContextSelector } from "./symbols/semantic-context-selection.mjs";
import { captureCommandInputs } from "./command/inputs/command-input-snapshot.mjs";
import { readImmutableCommandManifest } from "./command/inputs/command-acquisition-record.mjs";
import { acquireCommandInputLock } from "./command/inputs/command-acquisition-lock.mjs";
import { commandInputExclusions } from "./command/inputs/command-input-scope.mjs";
import { loadProjectSettings, discoverCollectionMetadata } from "../scripts/config-runtime.mjs";
import {
  relativePath,
  hash,
  candidateProjectLock,
  projectUsesIndex,
  projectRequestKey,
} from "./symbols/symbols-contract.mjs";
import { digest } from "./storage/content-identity.mjs";
import { atomicWrite } from "./storage/store.mjs";
import { withCommandInputDiskAdmission } from "./command/inputs/command-input-disk-admission.mjs";
import {
  pinSemanticExecutionInputs,
  retireSemanticInputsUnderPressure,
} from "./symbols/semantic-input-retention.mjs";
import { processIdentity, save } from "./storage/cache/disk-lifecycle.mjs";
import { finishWithCleanup, runCompilerCli } from "./execution/diagnostics.mjs";
import { semanticAssetPaths, minimalInputPaths } from "./symbols/semantic-input-selection.mjs";
import { resourcePlan } from "./execution/resources/resources.mjs";
import { buildResourceBudget } from "./execution/resources/build-resource-budget.mjs";
import { acquireHostMemory, capResourcePlan } from "./execution/resources/host-memory-budget.mjs";
import { readSymbolLock } from "./symbols/symbols-projects.mjs";
import { prepareHostIndexRuntime } from "./index/host-index-runtime-preparation.mjs";
import { INDEX_REUSE_MISS } from "./index/index-change-plan.mjs";

const lightweightIndexMinimumBytes = 2 ** 30;

function hasLightweightIndexProviders(configuration) {
  if (configuration.clangd !== undefined || configuration.goContextMode !== undefined) return false;
  const { providers = [], partialProviders = [] } = configuration;
  if (!Array.isArray(providers) || !Array.isArray(partialProviders)) return false;
  const declared = [...providers, ...partialProviders];
  return (
    declared.some((provider) => ["shell", "make"].includes(provider?.backend)) &&
    declared.every(
      (provider) =>
        ["shell", "make", "dockerfile"].includes(provider?.backend) && provider.variants === undefined,
    )
  );
}

async function hasIndexReceipts(root, cacheRelative, lock, projects) {
  const directory = path.join(root, cacheRelative, "symbols", "receipts");
  return (
    await Promise.all(
      projects.map(async (id) => {
        const request = projectRequestKey(id, lock.projects[id]);
        try {
          return (await stat(path.join(directory, request + ".json"))).isFile();
        } catch (error) {
          if (["ENOENT", "ENOTDIR"].includes(error.code)) return false;
          throw error;
        }
      }),
    )
  ).every(Boolean);
}

async function runIndexChild(args, root, env) {
  const child = spawn(process.execPath, args, { cwd: root, env, stdio: "inherit" });
  const interrupt = () => child.kill("SIGINT"),
    terminate = () => child.kill("SIGTERM");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  try {
    return await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code: code ?? 1, signal }));
    });
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
}

export function parseIndexCommand(argv, origin) {
  const projects = [],
    args = [];
  let output, operation;
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i],
      value = argv[i + 1];
    if (!["--project", "--output", "--operation"].includes(flag) || !value || value.startsWith("--"))
      throw Error("index requires --project ID and optional --output PATH");
    if (flag === "--project") projects.push(value);
    else if (flag === "--output") {
      if (output) throw Error("duplicate index output");
      output = path.resolve(origin, value);
    } else {
      if (operation || !["index", "plan", "update"].includes(value))
        throw Error("invalid or duplicate index operation");
      operation = value;
    }
  }
  if (!projects.length) throw Error("index requires at least one exact project ID");
  for (const id of [...new Set(projects)].sort()) args.push("--project", id);
  if (output) args.push("--output", output);
  if (operation) args.push("--operation", operation);
  return { projects: [...new Set(projects)].sort(), args, output, ...(operation ? { operation } : {}) };
}

export function semanticInputPaths(lock, projects, root) {
  // Index execution loads project settings without documentation consumers.
  // Adapter code and selected local source projects remain immutable inputs.
  const selected = projects.map((id) => {
    const project = lock.projects[id];
    if (!project) throw Error("unknown locked project: " + id);
    return project;
  });
  const paths = [
    "project.yaml",
    "symbols.lock.json",
    "config",
    ...semanticAssetPaths(selected),
    "srcs",
    "make",
    "Makefile",
    "licenses",
  ];
  if (root)
    for (const directory of discoverCollectionMetadata(root))
      paths.push(path.relative(root, path.join(directory, "collection.yaml")).split(path.sep).join("/"));
  for (const id of projects) {
    const project = lock.projects[id];
    if (!project) throw Error("unknown locked project: " + id);
    if (project.kind === "local") {
      relativePath(project.root, "local source root");
      if (!paths.some((base) => project.root === base || project.root.startsWith(base + "/")))
        paths.push(project.root);
    }
  }
  return minimalInputPaths(paths);
}

export async function freezeSemanticInputs({
  root,
  cacheRelative,
  paths,
  excludedPaths,
  disk,
  executionLease = false,
} = {}) {
  root = await realpath(root);
  relativePath(cacheRelative, "semantic cache");
  const storage = path.join(root, ".cache/semantic-inputs");
  const release = await acquireCommandInputLock(path.join(storage, "acquisition.lock"));
  let execution;
  try {
    let previous, previousRoot, head;
    try {
      head = JSON.parse(await readFile(path.join(storage, "head.json"), "utf8"));
      if (
        head.schema !== "semantic-input-head/1" ||
        head.origin !== root ||
        !/^snapshot-[a-f0-9]{20}-[A-Za-z0-9]+\/command-inputs\.json$/u.test(head.manifest ?? "")
      )
        throw Error("invalid semantic input head");
      previous = readImmutableCommandManifest(path.join(storage, head.manifest), {
        root,
        storage,
        sha256: head.sha256,
        identity: head.identity,
      });
      previousRoot = path.dirname(path.join(storage, head.manifest));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    return await withCommandInputDiskAdmission(
      { origin: root, storage, cacheRelative, disk, lazy: true },
      async (admitWrite) => {
        const capture = await captureCommandInputs({
          root,
          directory: storage,
          paths: minimalInputPaths(paths),
          excludedPaths,
          previousManifest: previous,
          previousRoot,
          verify: "fast",
          admitWrite,
        });
        capture.manifestFileDigest ??= digest(await readFile(capture.manifestPath));
        if (!capture.reusedTree) {
          await mkdir(path.join(root, cacheRelative), { recursive: true });
          await mkdir(path.dirname(path.join(capture.root, cacheRelative)), { recursive: true });
          await symlink(path.join(root, cacheRelative), path.join(capture.root, cacheRelative), "dir");
          if (
            await lstat(path.join(root, "PROJECTS")).catch((e) =>
              e.code === "ENOENT" ? null : Promise.reject(e),
            )
          )
            await symlink(path.join(root, "PROJECTS"), path.join(capture.root, "PROJECTS"), "dir");
        }
        const nextHead = {
          schema: "semantic-input-head/1",
          origin: root,
          manifest: path.relative(storage, capture.manifestPath).split(path.sep).join("/"),
          identity: capture.identity,
          sha256: capture.manifestFileDigest,
        };
        if (JSON.stringify(head) !== JSON.stringify(nextHead)) {
          const bytes = JSON.stringify(nextHead) + "\n";
          await admitWrite(Buffer.byteLength(bytes));
          await atomicWrite(path.join(storage, "head.json"), bytes);
        }
        if (executionLease)
          capture.executionLease = execution = await pinSemanticExecutionInputs(root, capture);
        return capture;
      },
    );
  } catch (error) {
    if (execution) await finishWithCleanup(error, [execution.release]);
    throw error;
  } finally {
    await release();
  }
}

export async function prepareSemanticCpuProfile(origin, directory) {
  if (directory === undefined) return null;
  relativePath(directory, "CPU profile directory");
  const target = path.resolve(origin, directory),
    reports = path.join(origin, "reports");
  if (
    !target.startsWith(reports + path.sep) ||
    !(await realpath(path.dirname(target))).startsWith((await realpath(reports)) + path.sep)
  )
    throw Error("CPU profile must use a new nested origin reports directory");
  await mkdir(target); // No overwrite and no following an existing output symlink.
  return {
    directory: target,
    file: path.join(target, "semantic-collector.cpuprofile"),
    boundary:
      "Node collector CPU samples only; excludes native language server CPU. Profiled elapsed time is not an uninstrumented benchmark.",
  };
}

export async function runFrozenIndex(
  argv,
  {
    origin = process.cwd(),
    onCaptured,
    environment = process.env,
    candidate,
    migration,
    profileDirectory,
  } = {},
) {
  origin = await realpath(origin);
  const cpuProfile = await prepareSemanticCpuProfile(origin, profileDirectory);
  let parsed,
    inputRelative,
    entry = "srcs/compiler/symbols/acceptance/symbols-prebuild.mjs";
  let candidateProject;
  if (candidate) {
    const inputPath = path.resolve(origin, candidate.input),
      prefix = path.resolve(origin, candidate.outputPrefix);
    inputRelative = path.relative(origin, inputPath).split(path.sep).join("/");
    relativePath(inputRelative, "candidate input");
    if (!prefix.startsWith(path.join(origin, "reports") + path.sep))
      throw Error("candidate report must remain under origin reports");
    candidateProject = JSON.parse(await readFile(inputPath, "utf8"));
    if (typeof candidateProject.id !== "string" || !candidateProject.project?.configuration)
      throw Error("explicit candidate project required");
    parsed = { projects: [candidateProject.id], args: [inputRelative, prefix] };
    entry = "srcs/scripts/collect-semantic-candidate.mjs";
    if (candidate.context !== undefined) {
      parsed.args.push(validateContextSelector(candidate.context));
      entry = "srcs/scripts/collect-semantic-context.mjs";
    }
  } else parsed = parseIndexCommand(argv, origin);
  if (migration) {
    if (parsed.operation && parsed.operation !== "index")
      throw Error("migration cannot use an incremental index operation");
    if (candidate || parsed.projects.length !== 1 || !parsed.output)
      throw Error("legacy migration needs one project and an explicit receipt");
    hash(migration.index, "explicit migration root");
    entry = "srcs/compiler/symbols/acceptance/symbols-legacy-migration.mjs";
    parsed.args = [parsed.projects[0], migration.index, parsed.output];
  }
  const config = loadProjectSettings(origin),
    cacheRelative = config.site.buildCacheDir;
  const hostRuntime = !candidate && !migration;
  let missingProjects = 0;
  if (!candidate && !migration) {
    const logical = await readSymbolLock(origin, { hostRuntime: false });
    for (const id of parsed.projects)
      if (!Object.hasOwn(logical.projects, id)) throw Error(`unknown locked project: ${id}`);
      else if (!projectUsesIndex(logical.projects[id]))
        throw Error(`${id}: 已配置为只核验源码（indexing: off）`);
  }
  if (!candidate && !migration && parsed.operation !== "plan") {
    await (
      await import("./navigation/recovery/navigation-cache-recovery.mjs")
    ).recoverFailedNavigationCache(path.join(origin, cacheRelative, "symbols"));
    const prepared = await prepareHostIndexRuntime(origin, {
      projects: parsed.projects,
      environment,
      explicitCollection: true,
    });
    missingProjects = prepared.missingProjects;
  }
  let lock = await readSymbolLock(origin, { hostRuntime });
  if (candidateProject) lock = candidateProjectLock(lock, candidateProject.id, candidateProject.project);
  const capture = await freezeSemanticInputs({
    root: origin,
    cacheRelative,
    paths: [...semanticInputPaths(lock, parsed.projects, origin), ...(inputRelative ? [inputRelative] : [])],
    excludedPaths: commandInputExclusions(config),
    disk: config.site.disk,
    executionLease: true,
  });
  let failure, commandRecord, commandReceipt, memoryLease;
  try {
    const frozenConfig = loadProjectSettings(capture.root);
    if (frozenConfig.site.buildCacheDir !== cacheRelative)
      throw Error("cache declaration changed while capturing index inputs");
    let frozenLock = await readSymbolLock(capture.root, { hostRuntime });
    if (inputRelative) {
      const frozenCandidate = JSON.parse(await readFile(path.join(capture.root, inputRelative), "utf8"));
      if (frozenCandidate.id !== candidateProject.id)
        throw Error("candidate identity changed during acquisition");
      frozenLock = candidateProjectLock(frozenLock, frozenCandidate.id, frozenCandidate.project);
    }
    const frozenPaths = semanticInputPaths(frozenLock, parsed.projects, capture.root);
    for (const source of frozenPaths)
      if (!capture.manifest.selected.some((base) => source === base || source.startsWith(base + "/")))
        throw Error("new local source declaration was not part of admitted inputs: " + source);
    const record = (commandRecord = {
      schema: "semantic-command/1",
      origin,
      input: capture.identity,
      manifest: capture.manifestPath,
      manifestDigest: capture.manifestFileDigest,
      projects: parsed.projects,
      entry,
      args: parsed.args,
      operation: parsed.operation ?? "index",
      acquisitionMs: capture.acquisitionMs,
      acquisition: {
        reusedTree: capture.reusedTree === true,
        fileCount: capture.manifest.files.length,
        phasesMs: capture.acquisitionTimings,
      },
      startedAt: new Date().toISOString(),
      published: false,
      owner: await processIdentity(),
      ...(cpuProfile ? { cpuProfile } : {}),
    });
    const receipt = (commandReceipt = path.join(
      origin,
      cacheRelative,
      "semantic-commands",
      randomUUID() + ".json",
    ));
    await atomicWrite(receipt, JSON.stringify({ ...record, status: "prepared" }) + "\n");
    console.error(
      "[symbols:input] " +
        JSON.stringify({
          input: capture.identity,
          files: capture.manifest.files.length,
          acquisitionMs: capture.acquisitionMs,
          receipt,
        }),
    );
    await onCaptured?.(capture);
    const requested = buildResourceBudget(
      resourcePlan(frozenConfig.build.resources),
      environment.AIRI_COMPILER_BUILD_BUDGET,
    );
    const env = {
      ...environment,
      AIRI_COMMAND_INDEX_HOST_RUNTIME: hostRuntime ? "resolved" : "logical",
      AIRI_COMMAND_SEMANTIC_ADMISSION:
        !candidate && !migration && parsed.operation !== "plan" ? "configured" : "locked",
      AIRI_COMMAND_INPUT_SNAPSHOT: capture.identity,
      AIRI_COMMAND_ORIGIN: origin,
      AIRI_COMMAND_INPUT_MANIFEST: capture.manifestPath,
      AIRI_COMMAND_INPUT_ROOT: capture.root,
      AIRI_COMPILER_DIAGNOSTIC_DIR:
        environment.AIRI_COMPILER_DIAGNOSTIC_DIR ?? path.join(origin, "srcs/.cache/diagnostics/compiler"),
      AIRI_SEMANTIC_COMMAND_RECEIPT: receipt,
    };
    // The package resolver also pins dependencies of generated modules residing
    // in the shared cache. A live node_modules overlay is not acceptable.
    const args = [
      ...(cpuProfile
        ? [
            "--cpu-prof",
            "--cpu-prof-dir=" + cpuProfile.directory,
            "--cpu-prof-name=semantic-collector.cpuprofile",
          ]
        : []),
      "--preserve-symlinks",
      "--preserve-symlinks-main",
      "--import",
      path.join(capture.root, "srcs/compiler/frozen-package-imports.mjs"),
      path.join(capture.root, record.entry),
      ...parsed.args,
    ];
    let result;
    const collect = async (requestedBytes, minimumBytes, reuseOnly = false) => {
      memoryLease = await acquireHostMemory({
        requestedBytes,
        minimumBytes,
        purpose: reuseOnly ? "index-reuse" : "index",
        ...(reuseOnly ? { maximumSafetyBytes: 2 * 2 ** 30 } : {}),
        scope: origin,
        waitForHeadroom: true,
      });
      return runIndexChild(args, capture.root, {
        ...env,
        AIRI_COMPILER_RESOURCES: JSON.stringify(capResourcePlan(requested, memoryLease.bytes)),
        AIRI_INDEX_REUSE_ONLY: reuseOnly ? "1" : "0",
      });
    };
    // A stale receipt file can still exist after host preparation found an
    // implementation miss. Reassembling retained inputs needs the ordinary
    // project budget and parallelism. Each child still verifies its own root.
    if (
      hostRuntime &&
      !cpuProfile &&
      !missingProjects &&
      (await hasIndexReceipts(origin, cacheRelative, frozenLock, parsed.projects))
    ) {
      // A receipt selects a bounded attempt to verify the index or assemble it
      // from completed collection proofs. A cold provider needs a new lease.
      const memoryBytes = Math.min(requested.memoryBytes, lightweightIndexMinimumBytes);
      result = await collect(memoryBytes, memoryBytes, true);
      if (result.code === INDEX_REUSE_MISS) {
        console.error(
          "[symbols:resources] retained inputs did not complete the index; requesting collection memory",
        );
        await memoryLease.release();
        memoryLease = undefined;
        result = undefined;
      }
    }
    if (!result) {
      // Only standalone parsers qualify for the smaller minimum. The usual
      // host lease still caps the requested plan to the available headroom.
      const lightweight =
        hostRuntime &&
        !cpuProfile &&
        parsed.operation !== "plan" &&
        parsed.projects.every((id) => hasLightweightIndexProviders(frozenLock.projects[id].configuration));
      const minimumBytes = lightweight ? lightweightIndexMinimumBytes : 8 * 2 ** 30;
      result = await collect(requested.memoryBytes, Math.min(requested.memoryBytes, minimumBytes));
    }
    await atomicWrite(
      receipt,
      JSON.stringify({
        ...record,
        status:
          result.code === 0
            ? migration
              ? "verified"
              : parsed.operation === "plan"
                ? "planned"
                : "collected"
            : "failed",
        ...result,
        finishedAt: new Date().toISOString(),
        lockDigest: digest(await readFile(path.join(capture.root, "symbols.lock.json"))),
      }) + "\n",
    );
    return { ...result, receipt, input: capture.identity };
  } catch (error) {
    failure = error;
    // A long-lived caller may survive an admission hook/spawn failure. Its
    // still-live PID must not turn the ended command into an immortal pin.
    if (commandReceipt)
      await finishWithCleanup(error, [
        () =>
          atomicWrite(
            commandReceipt,
            JSON.stringify({
              ...commandRecord,
              status: "failed",
              error: error.message,
              finishedAt: new Date().toISOString(),
            }) + "\n",
          ),
      ]);
    throw error;
  } finally {
    await finishWithCleanup(failure, [
      () => memoryLease?.release(),
      capture.executionLease.release,
      async () => {
        if (capture.reusedTree) return;
        // Full pin/process scans belong to explicit maintenance or real disk
        // pressure, not every edit. Admission still reserves every copied byte.
        try {
          const retirement = await retireSemanticInputsUnderPressure(origin, cacheRelative, {
            pressureFreeBytes: config.site.disk?.pressureFreeBytes,
          });
          await save(
            path.join(origin, cacheRelative, "semantic-command-retirements", randomUUID() + ".json"),
            retirement,
          );
        } catch (error) {
          console.warn("[symbols:input-retirement] retained: " + error.message);
        }
      },
    ]);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCompilerCli(async () => {
    process.exitCode = (await runFrozenIndex(process.argv.slice(2))).code;
  });
}
