import path from "node:path";
import { commandOutputLockName } from "../platform/build-lock.mjs";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import { loadProjectSettings } from "../scripts/config-runtime.mjs";
import { ContentStore, digest } from "../compiler/storage/store.mjs";
import { readReceipt } from "../compiler/output/transaction.mjs";
import { readPublishedCommand } from "../compiler/output/derived-command-publication.mjs";
import { acquireCommandInputLock } from "../compiler/command/inputs/command-acquisition-lock.mjs";
import { pinPendingCommandInputs } from "../compiler/command/inputs/command-pending-input-pins.mjs";
import { acquireMinimapBuildLock } from "../compiler/minimap/execution/minimap-build-lock.mjs";
import { openDslSourceInventory } from "../compiler/dsl-inspection/inventory/dsl-source-inventory-reader.mjs";
import { acquireReader } from "../compiler/storage/cache/disk-lifecycle.mjs";
import { currentObservation } from "../platform/task-progress.mjs";

/** Composition consumes the source build's actual frozen program and retained
 * tasks. Its derived controls advance that same issued output, allowing the
 * ordinary frozen minimap command to consume the composed page afterwards. */
export async function publishFrozenDslInspection(request) {
  const { root, sourceInputs, signal, readerLease, ...parameters } = request,
    config = loadProjectSettings(root),
    output = await realpath(path.resolve(root, sourceInputs.retainedOutput)),
    cache = path.join(root, config.site.buildCacheDir, "compiler"),
    stateFile = path.join(cache, digest(output).slice(0, 16), "state.json"),
    release = await acquireCommandInputLock(path.join(root, ".cache/command-inputs/command.lock"), {
      signal,
    });
  let pin, releaseArtifacts;
  try {
    const state = await readReceipt(stateFile),
      binding = await readPublishedCommand({ root, output, state });
    pin = await pinPendingCommandInputs({
      root,
      directory: binding.storage,
      capture: { identity: binding.receipt.snapshot, manifestPath: binding.receipt.manifest },
    });
    await release();
    releaseArtifacts = await acquireReader(state.artifactRoot, {
      purpose: "dsl-inspection",
      signal,
      borrow: readerLease,
    });
    const store = new ContentStore(state.artifactRoot),
      body = await store.put(
        JSON.stringify({ ...parameters, sourceInputs: { ...sourceInputs, retainedOutput: output } }),
      );
    signal?.throwIfAborted();
    const observation = currentObservation();
    observation?.opaque("冻结进程读取原文并提交集中页，装配进度由子任务报告", output);
    return await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [path.join(binding.snapshotRoot, "srcs/tools/playground-dsl-publish.mjs"), "--publish", body],
        {
          cwd: binding.snapshotRoot,
          env: {
            ...process.env,
            ...(observation && { DOCS_TASK_PARENT: observation.id }),
            AIRI_COMMAND_INPUT_SNAPSHOT: binding.receipt.snapshot,
            AIRI_COMMAND_INPUT_MANIFEST: binding.receipt.manifest,
            AIRI_COMMAND_INPUT_ROOT: binding.snapshotRoot,
            AIRI_COMMAND_ORIGIN: root,
            AIRI_COMMAND_CACHE_RELATIVE: config.site.buildCacheDir,
            AIRI_COMPILER_OUTPUT_ROOT: output,
          },
          stdio: ["inherit", "inherit", "inherit", "ipc"],
        },
      );
      let result;
      const interrupt = () => child.kill("SIGTERM"),
        cleanup = () => signal?.removeEventListener("abort", interrupt);
      signal?.addEventListener("abort", interrupt, { once: true });
      child.on("message", (message) => {
        result = message;
      });
      child.once("error", (error) => {
        cleanup();
        reject(error);
      });
      child.once("exit", (code, reason) => {
        cleanup();
        if (code === 0 && result) resolve(result);
        else reject(Error("冻结 DSL 页面生产未完成：" + (reason ?? code)));
      });
    });
  } finally {
    await releaseArtifacts?.();
    await pin?.release();
    await release();
  }
}

if (process.argv[2] === "--publish") {
  const root = fileURLToPath(new URL("../../", import.meta.url)),
    config = loadProjectSettings(root),
    output = process.env.AIRI_COMPILER_OUTPUT_ROOT,
    lifetime = new AbortController(),
    cancel = () => lifetime.abort(Error("DSL 页面生产已取消"));
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  process.on("disconnect", cancel);
  let release;
  try {
    release = await acquireMinimapBuildLock(
      path.join(process.env.AIRI_COMMAND_ORIGIN, config.site.buildCacheDir, commandOutputLockName(output)),
      { signal: lifetime.signal },
    );
    const state = await readReceipt(
        path.join(root, config.site.buildCacheDir, "compiler", digest(output).slice(0, 16), "state.json"),
      ),
      binding = await readPublishedCommand({ root: process.env.AIRI_COMMAND_ORIGIN, output, state });
    if (binding.receipt.snapshot !== process.env.AIRI_COMMAND_INPUT_SNAPSHOT)
      throw Error("来源冻结版本已经改变，请重新运行同一 Make 命令");
    const store = new ContentStore(state.artifactRoot),
      request = JSON.parse(await store.get(process.argv[3])),
      { buildDslInspectionPage } = await import("./playground/dsl/playground-dsl-page.mjs"),
      { generateDsl } = await import("./playground/dsl/playground-dsl.mjs");
    const inventory = await openDslSourceInventory(request.generated.sourceInventory.root, {
      manifest: request.generated.sourceInventory.manifest,
    });
    const sources = [];
    try {
      for (const source of inventory.sources(lifetime.signal)) sources.push(source.identity);
    } finally {
      inventory.close();
    }
    const // Source maintenance has completed before this immutable snapshot was
      // issued. Catalogue and composition now read exactly those same bytes.
      generated = await generateDsl({
        root,
        selection: request.selection,
        sources,
        frozen: true,
        signal: lifetime.signal,
      }),
      result =
        generated.documents === sources.length
          ? await buildDslInspectionPage({ ...request, generated, root, signal: lifetime.signal })
          : (() => {
              throw Error("冻结库存未覆盖已编译的全部来源");
            })();
    process.send(result);
  } finally {
    await release?.();
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
    process.removeListener("disconnect", cancel);
    process.disconnect();
  }
}
