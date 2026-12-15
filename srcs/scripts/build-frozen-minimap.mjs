#!/usr/bin/env node
import path from "node:path";
import { commandOutputLockName } from "../platform/build-lock.mjs";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import { readFile } from "node:fs/promises";
import { loadProjectConfig } from "./config-runtime.mjs";
import { frameworkPath } from "./project-location.mjs";
import { digest } from "../compiler/storage/content-identity.mjs";
import { resourcePlan } from "../compiler/execution/resources/resources.mjs";
import { acquireCommandInputLock } from "../compiler/command/inputs/command-acquisition-lock.mjs";
import { pinPendingCommandInputs } from "../compiler/command/inputs/command-pending-input-pins.mjs";
import { readPublishedCommand } from "../compiler/output/derived-command-publication.mjs";
import { serviceLocation, requestService } from "../compiler/command/service-runtime.mjs";

/** Native work is still part of this build workflow. Keep only an existing
 * matching coordinator's idle timer active; memory-pressure reclamation stays
 * independent, and an absent/stopped coordinator is never started here. */
function keepCompilerActive(root) {
  if (process.platform !== "linux" || process.env.AIRI_COMPILER_DAEMON === "0") return () => {};
  const controller = new AbortController();
  let timer,
    pending = false,
    pid;
  const stop = () => {
    clearInterval(timer);
    controller.abort(Error("Native build finished"));
  };
  const location = serviceLocation(root, { ...process.env, AIRI_COMPILER_COMMAND_SERVICE: "frozen/1" });
  const ping = async () => {
    if (pending || controller.signal.aborted) return;
    pending = true;
    try {
      const state = await requestService(
        await location,
        { method: "status" },
        { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(1500)]) },
      );
      if (state.stopping || (pid !== undefined && state.pid !== pid)) {
        stop();
        return;
      }
      pid = state.pid;
      console.log("[minimap] " + JSON.stringify({ phase: "compiler-idle-keepalive", pid }));
    } catch {
      stop();
    } finally {
      pending = false;
    }
  };
  timer = setInterval(() => void ping(), 300000);
  timer.unref();
  void ping();
  return stop;
}

export async function buildFrozenMinimap({
  root = path.resolve(fileURLToPath(new URL("../../", import.meta.url))),
  args = process.argv.slice(2),
} = {}) {
  const profileAt = args.indexOf("--profile");
  let profile;
  if (profileAt >= 0) {
    profile = args[profileAt + 1];
    if (!profile || profile.startsWith("--") || args.lastIndexOf("--profile") !== profileAt)
      throw Error("minimap --profile requires one resource profile");
    args = [...args.slice(0, profileAt), ...args.slice(profileAt + 2)];
  }
  const all = args.includes("--all");
  const selected = args.some((arg) => ["--collection", "--document", "--html"].includes(arg));
  if ((!all && !selected) || (all && selected))
    throw Error("缩略图须指定 --collection、--document 或 --all；全量与局部选择不能混用");
  args = args.filter((arg) => arg !== "--all");
  const config = loadProjectConfig(root),
    output = path.resolve(process.env.AIRI_COMPILER_OUTPUT_ROOT ?? path.join(root, config.site.distRoot));
  const storage = path.join(root, ".cache/command-inputs");
  const release = await acquireCommandInputLock(path.join(storage, "command.lock"));
  let pin;
  try {
    // Dispatch consumes only generation, commandInputs and artifactRoot from the
    // atomic receipt header. readPublishedCommand authenticates them against the
    // privately issued command; the child reads the output ownership it uses.
    const state = await readFile(
      path.join(root, config.site.buildCacheDir, "compiler", digest(output).slice(0, 16), "state.json"),
      "utf8",
    )
      .then(JSON.parse)
      .catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
    if (!state) throw Error("No formal build receipt; run make build first");
    const binding = await readPublishedCommand({ root, output, state });
    pin = await pinPendingCommandInputs({
      root,
      directory: storage,
      capture: { identity: binding.receipt.snapshot, manifestPath: binding.receipt.manifest },
    });
    await release();
    const frozenConfig = loadProjectConfig(binding.snapshotRoot);
    if (
      frozenConfig.site.buildCacheDir !== config.site.buildCacheDir ||
      frozenConfig.site.distRoot !== config.site.distRoot
    )
      throw Error("Minimap paths differ from the producing frozen build");
    console.log("[minimap:snapshot] " + binding.receipt.snapshot);
    // Keep the author's compiler state while thumbnails run. Native lanes use
    // live physical headroom; the existing host-memory reclaimer can retire idle
    // compiler workers on actual pressure without discarding every warm build.
    // Scheduling consumes the same host/project resource policy as a body
    // build. It is deliberately outside the frozen rendering identity.
    const resources =
      profile || !process.env.AIRI_COMPILER_RESOURCES
        ? resourcePlan(frozenConfig.build.resources, profile)
        : JSON.parse(process.env.AIRI_COMPILER_RESOURCES);
    const memoryBytes = Math.min(
      resources.memoryBytes,
      process.env.AIRI_DOCS_MEMORY_BYTES === undefined
        ? resources.memoryBytes
        : Number(process.env.AIRI_DOCS_MEMORY_BYTES),
    );
    const env = {
      ...process.env,
      AIRI_COMPILER_RESOURCES: JSON.stringify(resources),
      AIRI_DOCS_MEMORY_BYTES: String(memoryBytes),
      UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE ?? String(availableParallelism()),
      AIRI_COMMAND_INPUT_SNAPSHOT: binding.receipt.snapshot,
      AIRI_COMMAND_INPUT_MANIFEST: binding.receipt.manifest,
      AIRI_COMMAND_ORIGIN: root,
      AIRI_COMMAND_INPUT_ROOT: binding.snapshotRoot,
      AIRI_COMMAND_CACHE_RELATIVE: config.site.buildCacheDir,
      AIRI_COMPILER_OUTPUT_ROOT: output,
      AIRI_COMPILER_LOCK_PATH:
        output === path.join(root, config.site.distRoot)
          ? path.join(root, config.site.buildCacheDir, "build.lock")
          : path.join(root, config.site.buildCacheDir, commandOutputLockName(output)),
    };
    const stopKeepalive = keepCompilerActive(root);
    const framework = frameworkPath(binding.snapshotRoot);
    try {
      return await new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [path.join(framework, "compiler/minimap-prebuild.mjs"), ...args],
          {
            // The task supervisor signals our entire group. Native owns graceful RPC
            // cancellation; isolate it so forwarding cannot deliver the same signal twice
            // or interrupt its service children before browser cleanup has drained.
            cwd: framework,
            env: { ...env, AIRI_MINIMAP_OWNER_IPC: "1" },
            stdio: ["inherit", "inherit", "inherit", "ipc"],
            detached: process.platform !== "win32",
          },
        );
        let cancelling = false;
        const cancel = (signal) => {
          if (!cancelling) {
            cancelling = true;
            child.kill(signal);
          }
        };
        const interrupt = () => cancel("SIGINT"),
          terminate = () => cancel("SIGTERM");
        const cleanup = () => {
          process.removeListener("SIGINT", interrupt);
          process.removeListener("SIGTERM", terminate);
        };
        // Keep absorbing repeated interrupts until the owned child finishes cleanup.
        process.on("SIGINT", interrupt);
        process.on("SIGTERM", terminate);
        child.once("error", (error) => {
          cleanup();
          reject(error);
        });
        child.once("exit", (code, signal) => {
          cleanup();
          signal ? reject(Error("Frozen minimap terminated: " + signal)) : resolve(code);
        });
      });
    } finally {
      stopKeepalive();
    }
  } finally {
    await pin?.release();
    await release();
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await buildFrozenMinimap();
