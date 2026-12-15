#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { access, mkdir } from "node:fs/promises";
import { generateFramework } from "./playground/playground-framework.mjs";
import { generateDsl } from "./playground/dsl/playground-dsl.mjs";
import { loadDslSourceSet, dslCompilationDocuments } from "./playground/dsl/playground-dsl-page.mjs";
import { publishFrozenDslInspection } from "./playground-dsl-publish.mjs";
import { prepareDslResourceSources, maintainDslSources } from "./playground/dsl/playground-dsl-resources.mjs";
import { servePlayground } from "./playground-preview.mjs";
import { withTask } from "../platform/task-progress.mjs";
import { keyOf } from "../compiler/storage/content-identity.mjs";
import { acquireReader } from "../compiler/storage/cache/disk-lifecycle.mjs";
import { loadCacheSettings } from "../scripts/config-runtime.mjs";
import {
  playgroundBaseline,
  printInspectionLinks,
  savePlaygroundBaseline,
} from "./playground/playground-baseline.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url)),
  args = process.argv.slice(2),
  option = (name, fallback) => {
    const at = args.indexOf(name);
    return at < 0 ? fallback : args[at + 1];
  },
  kind = option("--kind");
if (!["dsl", "framework"].includes(kind)) throw Error("请选择 KIND=dsl 或 KIND=framework");
const map = option("--map", kind === "framework" ? "1" : "0");
if (!["0", "1"].includes(map)) throw Error("MAP=0 或 MAP=1");
if (kind !== "dsl" && args.includes("--source-set")) throw Error("SOURCESET 仅用于 dsl 来源选择");
if ((args.includes("--serve") || args.includes("--watch")) && args.includes("--generate-only"))
  throw Error("GENERATE=1 只生成输入；预览需要完整构建");
if (args.includes("--watch")) {
  const { watchPlayground } = await import("./playground/playground-development.mjs");
  await watchPlayground({ root, args, kind });
  process.exit(0);
}
const publishArtifact = async (artifact) => {
  await savePlaygroundBaseline(playgroundBaseline(root, args), artifact);
  if (process.send)
    await new Promise((resolve, reject) =>
      process.send({ type: "playground-built", artifact }, (error) => (error ? reject(error) : resolve())),
    );
};
const lifetime = new AbortController();
for (const event of ["SIGINT", "SIGTERM", "disconnect"]) process.once(event, () => lifetime.abort());
const run = async (command, argv, env, label) =>
  withTask(label, async (current) => {
    current.opaque("由正式编译器报告内部阶段与实际工作量");
    lifetime.signal.throwIfAborted();
    const child = spawn(command, argv, {
      cwd: root,
      env: { ...process.env, ...env, DOCS_TASK_PARENT: current.id },
      stdio: "inherit",
      detached: process.platform !== "win32",
    });
    const cancel = () => {
      try {
        if (process.platform === "win32") child.kill("SIGTERM");
        else process.kill(-child.pid, "SIGTERM");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    };
    lifetime.signal.addEventListener("abort", cancel, { once: true });
    if (lifetime.signal.aborted) cancel();
    try {
      await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code, signal) =>
          code === 0 ? resolve() : reject(Error(`${command}: ${signal ?? code}`)),
        );
      });
    } finally {
      lifetime.signal.removeEventListener("abort", cancel);
    }
  });
const previewOutput = async (artifact) => {
  const preview = await servePlayground({
    directory: artifact.output,
    entry: artifact.entry,
    port: Number(option("--port", kind === "dsl" ? 18814 : 18813)),
    signal: lifetime.signal,
  });
  console.log(preview.url);
  if (kind === "dsl") printInspectionLinks(preview.url, artifact);
  if (!preview.reused)
    await withTask("本地预览已就绪", async (current) => {
      current.current(preview.url, "等待浏览器访问或退出");
      current.update({ state: "waiting", waitingReason: "预览服务正在提供已构建产物" });
      await preview.closed;
    });
};
if (kind === "dsl") {
  const artifacts = path.join(root, loadCacheSettings(root).buildCacheDir, "compiler/shared");
  await mkdir(artifacts, { recursive: true });
  // The catalogue exists before the ordinary source command and becomes part
  // of the derived publication afterwards. Keep the same cache leased across
  // that hand-off; the preview itself needs no compiler cache reservation.
  const releaseArtifacts = await acquireReader(artifacts, {
    purpose: "dsl-playground",
    waitMs: 60000,
    signal: lifetime.signal,
  });
  let preview;
  try {
    const selection = await loadDslSourceSet(root, option("--source-set")),
      sourceInputs = selection ?? {
        id: "business",
        prepare: "business",
        retainedOutput: ".cache/site/playground/dsl/business/source-html",
      };
    if (
      sourceInputs.prepare !== "framework" &&
      ["--sections", "--depth", "--paragraphs"].some((name) => args.includes(name))
    )
      throw Error("SECTIONS、DEPTH 和 PARAGRAPHS 需要 framework 系列或以 framework 为来源的 DSL 集合");
    if (sourceInputs?.prepare === "framework") {
      const present = await access(path.join(root, "docs/playground/framework/collection.yaml")).then(
        () => true,
        (error) => {
          if (error.code === "ENOENT") return false;
          throw error;
        },
      );
      await withTask("准备选中的真实 framework 来源", () =>
        generateFramework({
          root,
          minimap: false,
          sections: Number(option("--sections", "0")),
          depth: Number(option("--depth", "0")),
          paragraphs: Number(option("--paragraphs", "0")),
          ...(present ? { only: sourceInputs.sources.map((source) => path.posix.basename(source)) } : {}),
          signal: lifetime.signal,
        }),
      );
    } else if (sourceInputs?.prepare === "dsl-resources") {
      await withTask("准备原生 DSL 资源的普通来源文档", () =>
        prepareDslResourceSources(root, sourceInputs, lifetime.signal),
      );
    }
    await withTask("维护来源并核对原文交接", () => maintainDslSources(root, sourceInputs, lifetime.signal));
    const inventory = await generateDsl({
      root,
      signal: lifetime.signal,
      raw: args.includes("--raw"),
      selection,
    });
    console.log(JSON.stringify({ kind, minimap: map === "1", ...inventory }, null, 2));
    let acceptedInputs = sourceInputs;
    if (sourceInputs?.prepare && !args.includes("--generate-only")) {
      const documents = [];
      for await (const document of dslCompilationDocuments(inventory, sourceInputs, lifetime.signal))
        documents.push("--document", document);
      // The production artifact binds its exact document selection. Preserve
      // that rule when sources are added or removed, while byte edits in the
      // same selection continue to reuse ordinary incremental compilation.
      acceptedInputs = {
        ...sourceInputs,
        retainedOutput: path.join(
          ".cache/site/pi",
          keyOf(sourceInputs.retainedOutput, documents, { minimap: map === "1" }),
        ),
      };
      await run(
        process.execPath,
        [
          path.join(root, "srcs/compiler/command-service-cli.mjs"),
          "build",
          ...documents,
          "--retain-document-inputs",
        ],
        { AIRI_COMPILER_OUTPUT_ROOT: path.resolve(root, acceptedInputs.retainedOutput) },
        "保留选中来源的正式编译输入",
      );
    }
    if (!args.includes("--generate-only")) {
      const artifact = await withTask("正式生成并发布原生 DSL 页面", () =>
        publishFrozenDslInspection({
          root,
          generated: inventory,
          selection,
          sourceInputs: acceptedInputs,
          readerLease: releaseArtifacts,
          minimap: map === "1",
          signal: lifetime.signal,
        }),
      );
      console.log(JSON.stringify({ kind, ...artifact }, null, 2));
      if (map === "1" && !args.includes("--development"))
        await run(
          "make",
          ["build", "ACTION=minimap", "SCOPE=playground/dsl", `AIRI_COMPILER_OUTPUT_ROOT=${artifact.output}`],
          undefined,
          "构建集中页的真实全篇缩略图",
        );
      await publishArtifact(artifact);
      if (args.includes("--serve")) preview = artifact;
    }
  } finally {
    await releaseArtifacts();
  }
  if (preview) await previewOutput(preview);
  process.exit(0);
}
const generated = await withTask("生成 framework 原生检查材料", () =>
    generateFramework({
      root,
      minimap: map === "1",
      sections: Number(option("--sections", "0")),
      depth: Number(option("--depth", "0")),
      paragraphs: Number(option("--paragraphs", "0")),
      signal: lifetime.signal,
    }),
  ),
  output = playgroundBaseline(root, args).frameworkOutput;
if (!args.includes("--generate-only")) {
  await run(
    process.execPath,
    [
      path.join(root, "srcs/compiler/command-service-cli.mjs"),
      "build",
      ...generated.collections.flatMap((collection) => ["--collection", collection]),
      "--retain-document-inputs",
    ],
    { AIRI_COMPILER_OUTPUT_ROOT: output },
    "正式编译 framework 检查文档",
  );
  if (map === "1" && !args.includes("--development"))
    await run(
      "make",
      ["build", "ACTION=minimap", `SCOPE=${generated.collection}`, `AIRI_COMPILER_OUTPUT_ROOT=${output}`],
      undefined,
      "构建真实全篇缩略图",
    );
}
console.log(JSON.stringify({ kind, ...generated, minimap: map === "1", output }, null, 2));
if (!args.includes("--generate-only"))
  await publishArtifact({ output, entry: generated.entry.replace(/\.md$/u, ".html") });
if (args.includes("--serve")) {
  await previewOutput({ output, entry: generated.entry.replace(/\.md$/u, ".html") });
}
// The watch host waits for completion after receiving the accepted artifact.
// Its IPC channel must not keep a finished framework command alive.
if (process.connected) process.disconnect();
