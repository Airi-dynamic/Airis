import path from "node:path";
import { fork } from "node:child_process";
import { readFile, mkdir, realpath } from "node:fs/promises";
import { createDevelopmentServer } from "../../compiler/development/dev-server.mjs";
import { loadCacheSettings, loadProjectConfig } from "../../scripts/config-runtime.mjs";
import { readReceipt } from "../../compiler/output/transaction.mjs";
import { readPublishedCommand } from "../../compiler/output/derived-command-publication.mjs";
import { composeOutputManifests, outputManifestRecord } from "../../compiler/output/output-manifest.mjs";
import { withTask } from "../../platform/task-progress.mjs";
import { digest } from "../../compiler/storage/store.mjs";
import { playgroundBaseline, printInspectionLinks, savePlaygroundBaseline } from "./playground-baseline.mjs";
import { importClosure } from "../../compiler/storage/dependencies/module-closure.mjs";

/** The watch host consumes the very same frozen command as the one-shot Make
 * entry. Only committed receipts reach the development server; subprocess
 * progress and failed output never become a second HTML production path. */
export async function watchPlayground({ root, args, kind }) {
  const buildArgs = ["--development"];
  let port = kind === "dsl" ? 18814 : 18813;
  for (let at = 0; at < args.length; at++) {
    if (args[at] === "--port") port = Number(args[++at]);
    else if (!["--watch", "--serve"].includes(args[at])) buildArgs.push(args[at]);
  }
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw Error("PORT 需要有效端口号");
  const cache = path.resolve(root, loadCacheSettings(root).buildCacheDir),
    baseline = playgroundBaseline(root, buildArgs),
    { scope, directory, pointer } = baseline;
  await mkdir(directory, { recursive: true });
  let artifact;
  try {
    const saved = JSON.parse(await readFile(pointer, "utf8"));
    if (saved.scope === scope) artifact = saved.artifact;
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
  const entry =
    kind === "dsl"
      ? "playground/dsl/00-【DSL检查】全部类型与原生交互.html"
      : "playground/framework/00-【框架检查】阅读器与门户的完整交互.html";
  const readAccepted = async (value) => {
    if (!value || value.entry !== entry || !path.isAbsolute(value.output)) return null;
    const state = await readReceipt(
      path.join(cache, "compiler", digest(value.output).slice(0, 16), "state.json"),
    );
    if (!state) return null;
    const binding = await readPublishedCommand({ root, output: value.output, state }),
      capturedConfig = await loadProjectConfig(binding.snapshotRoot),
      configuredBase = capturedConfig.site.base ?? capturedConfig.s3.bucket,
      base = "/" + configuredBase.replace(/^\/+|\/+$/gu, "") + "/";
    const outputs = outputManifestRecord(
      composeOutputManifests(
        state.root.outputs,
        ...Object.values(state.collections).map((row) => row.outputs),
      ),
    );
    if (!outputs[entry]) return null;
    const frozenRoots = new Map([[binding.snapshotRoot, true]]),
      watchFiles = [];
    for (let file of Object.keys(state.inputs ?? {})) {
      if (file.split(path.sep).includes("node_modules")) continue;
      if (file.startsWith(binding.storage + path.sep)) {
        // The ordinary host preserves a lexical runtime symlink while the
        // composed page uses the immutable snapshot path. Resolve the actual
        // alias against this issued input root before mapping watch hints.
        const relative = path.relative(binding.storage, file),
          frozenRoot = path.join(binding.storage, relative.split(path.sep)[0]);
        if (!frozenRoots.has(frozenRoot))
          frozenRoots.set(
            frozenRoot,
            (await realpath(frozenRoot).catch((error) => {
              if (error.code === "ENOENT") return null;
              throw error;
            })) === binding.snapshotRoot,
          );
        if (frozenRoots.get(frozenRoot)) file = path.join(root, path.relative(frozenRoot, file));
      }
      if (!file.startsWith(path.join(root, ".cache") + path.sep)) watchFiles.push(file);
    }
    return {
      generation: state.generation,
      receipt: state.transaction,
      base,
      artifactRoot: state.artifactRoot,
      outputs,
      // The frozen source recipes remain owned by the command. The composed
      // page must not advertise drafts of its separate ordinary source pages.
      watchFiles: [...new Set(watchFiles)],
    };
  };
  const produce = async ({ signal, frontend = false, baseline, javascript = false }) =>
    withTask(frontend ? "更新浏览器资源" : "更新检查材料", async (current) => {
      const child = fork(
        path.join(
          root,
          frontend ? "srcs/compiler/development/development-assets.mjs" : "srcs/tools/playground.mjs",
        ),
        frontend ? [] : buildArgs,
        {
          cwd: root,
          env: { ...process.env, DOCS_TASK_PARENT: current.id },
          execArgv: [],
          stdio: ["ignore", "pipe", "pipe", "ipc"],
        },
      );
      let produced,
        assetResult,
        errors = "";
      child.stdout.on("data", (bytes) => process.stdout.write(bytes));
      child.stderr.on("data", (bytes) => {
        process.stderr.write(bytes);
        errors = (errors + bytes).slice(-12000);
      });
      child.on("message", (message) => {
        if (message?.type === "playground-built") produced = message.artifact;
        if (message?.type === "playground-assets-built") assetResult = message.result;
      });
      if (frontend)
        child.send({
          root,
          baseline,
          entry,
          javascript,
        });
      await new Promise((resolve, reject) => {
        const cancel = () => child.kill("SIGTERM");
        signal.addEventListener("abort", cancel, { once: true });
        if (signal.aborted) cancel();
        child.once("error", (error) => {
          signal.removeEventListener("abort", cancel);
          reject(error);
        });
        child.once("exit", (code, reason) => {
          signal.removeEventListener("abort", cancel);
          if (signal.aborted) reject(signal.reason);
          else if (code === 0 && (produced || assetResult)) resolve();
          else reject(Error(`playground 构建失败（${reason ?? code}）\n${errors.trim()}`));
        });
      });
      signal.throwIfAborted();
      return frontend ? assetResult : produced;
    });
  let resolveClosed, previewUrl;
  const closed = new Promise((resolve) => (resolveClosed = resolve));
  const server = await createDevelopmentServer({
    root,
    outputRoot: directory,
    port,
    entry,
    autoReload: true,
    reconcileMs: 30000,
    inputDirectories: ["srcs/playground", "srcs/tools/playground"],
    // These files are outputs of the playground/source environment recipes.
    // Their original assets/configuration remain watched and authenticated.
    managedInputs: [
      "docs/playground",
      "config/version.yaml",
      "srcs/src/shared/public-config.generated.ts",
    ],
    initial: async () => {
      if (!artifact && kind === "framework") artifact = { output: baseline.frameworkOutput, entry };
      try {
        return await readAccepted(artifact);
      } catch (error) {
        console.error("[playground] 上次产物不可复用，将重新准备：" + error.message);
        return null;
      }
    },
    presentationBuild: {
      async accept(change) {
        const changes = change.changeSet?.changes ?? [];
        const browserOnly =
          changes.length > 0 &&
          changes.every(({ path: file }) =>
            ["srcs/src/styles/", "srcs/src/client/"].some((prefix) =>
              file.startsWith(path.join(root, prefix)),
            ),
          );
        if (!browserOnly) return false;
        // Some browser modules also provide real SSR values. Classify by the
        // current renderer imports, including resolution candidates, so their
        // shell output is rebuilt alongside the changed client program.
        const renderer = await importClosure([path.join(root, "srcs/compiler/renderer/render-entry.tsx")], {
          strict: true,
        });
        return changes.every(({ path: file }) => !renderer.has(path.resolve(file)));
      },
      build: ({ baseline, change, signal }) =>
        produce({
          signal,
          frontend: true,
          baseline,
          javascript:
            change.force || change.changeSet.changes.some(({ path: file }) => !file.endsWith(".css")),
        }),
    },
    build: async ({ signal }) => {
      const produced = await produce({ signal });
      const result = await readAccepted(produced);
      if (!result) throw Error("playground 构建未发布匹配入口的完整产物");
      await savePlaygroundBaseline(baseline, produced);
      const changed = JSON.stringify(artifact?.inspectionCounts) !== JSON.stringify(produced.inspectionCounts);
      artifact = produced;
      if (previewUrl && changed && kind === "dsl") printInspectionLinks(previewUrl, artifact);
      return result;
    },
  });
  previewUrl = server.url + encodeURI(entry);
  console.log(`[playground:watch] ${previewUrl}`);
  if (kind === "dsl") printInspectionLinks(previewUrl, artifact);
  console.log("保存 srcs/playground 中的样稿或前端源码后自动更新。构建失败时保留上一有效页面。");
  const stop = () => {
    void server.close().then(resolveClosed, (error) => {
      console.error(error);
      process.exitCode = 1;
      resolveClosed();
    });
  };
  for (const event of ["SIGINT", "SIGTERM"]) process.once(event, stop);
  try {
    await withTask("前端开发服务已就绪", async (current) => {
      current.current(server.url + encodeURI(entry), "监听材料与前端源码修改");
      current.update({ state: "waiting", waitingReason: "等待文件修改或浏览器操作" });
      await closed;
    });
  } finally {
    for (const event of ["SIGINT", "SIGTERM"]) process.removeListener(event, stop);
  }
}
