#!/usr/bin/env node
/** Publication delivers live native maps by default; prebuilt mode continues
 * native thumbnails from the body's frozen input.
 * The destination transport runs under the existing publication lease. */
import path from "node:path";
import { randomUUID } from "node:crypto";
import { projectRootPath, projectConfig } from "./project-config.mjs";
import { mainCommandService } from "../compiler/command-service-cli.mjs";
import { buildFrozenMinimap } from "./build-frozen-minimap.mjs";
import {
  buildAndPublish,
  publishCommand,
  publicationOutputRoot,
  acquirePublicationLease,
  validatePublicationBuildScope,
} from "../compiler/publication-command.mjs";
import { runCompilerCli, finishWithCleanup } from "../compiler/execution/diagnostics.mjs";
import { parseBuildOptions, resolveMapDelivery } from "../compiler/execution/build-options.mjs";
import { runPublicationProcess } from "../compiler/publication/delivery/publication-process.mjs";
import { mkdir, readFile } from "node:fs/promises";
import { atomicWrite } from "../compiler/storage/store.mjs";
import { acquireReader } from "../compiler/storage/cache/disk-lifecycle.mjs";
import { discoverCollectionMetadata, loadCollectionConfig } from "./config-runtime.mjs";
import { selectCollections } from "./config/collection-selection.mjs";
import { collectionNames, documentMode } from "./page/document-catalog.mjs";

await runCompilerCli(async () => {
  const input = process.argv.slice(2),
    website = input[0] === "--website";
  if (website) input.shift();
  const split = input.indexOf("--publish");
  if (split < 0) throw Error("full publication requires --publish before upload options");
  let buildArgs = input.slice(0, split),
    args = input.slice(split + 1);
  const loopback = Boolean(process.env.AIRI_LOCAL_PUBLICATION_SIMULATION);
  const sweep = args.includes("--all") && !website && !loopback;
  if (website && args.includes("--pre")) throw Error("PRE 产物不能发布到独立网站");
  let buildScopeArgs = args;
  if (args.includes("--pre") && args.includes("--all")) {
    const source = path.join(projectRootPath, projectConfig.site.srcRoot);
    const previewCollections = discoverCollectionMetadata(projectRootPath).flatMap((directory) => {
      const config = loadCollectionConfig(directory, projectRootPath);
      const id = path.relative(source, directory).split(path.sep).join("/");
      return !config.publish &&
        config.previewPublish &&
        collectionNames(directory).some((name) => documentMode(config, name) === "publish")
        ? [id]
        : [];
    });
    const selected = selectCollections(previewCollections, {
      excluded: projectConfig.collections?.excludeDefault,
    });
    if (!selected.length && !sweep) throw Error("没有声明 PRE 发布的集合");
    if (selected.length) {
      const scope = selected.flatMap((id) => ["--collection", id]);
      buildArgs = [...buildArgs.filter((arg) => arg !== "--all"), ...scope];
      buildScopeArgs = [...args.filter((arg) => arg !== "--all"), ...scope];
      if (!sweep) args = buildScopeArgs;
    }
  }
  const options = parseBuildOptions(buildArgs);
  validatePublicationBuildScope(options, buildScopeArgs);
  const mapDelivery = resolveMapDelivery(options, projectConfig);
  if (options.documents?.length || options.verifyOnly)
    throw Error(
      "ordinary publication requires a collection build; document batches use their explicit publication entry",
    );
  if (website && (!options.all || args.some((arg) => !["--all", "--dry-run"].includes(arg))))
    throw Error("网站发布须显式使用 SCOPE=all；不能与 PRE、集合选择或 bucket 操作组合");
  const producerFlags = new Set(["--all", "-c", "--collection", "--pre", "--dry-run", "--compress"]);
  const producer =
    !sweep &&
    mapDelivery === "live" &&
    (website || args.every((arg) => !arg.startsWith("-") || producerFlags.has(arg.split("=", 1)[0])));
  if (loopback && (!producer || website))
    throw Error("loopback requires ordinary publication with live maps");
  const invoke = (argv, cwd = projectRootPath, environment, options) =>
    runPublicationProcess(argv, cwd, environment, options);
  if (
    website &&
    (await invoke(["srcs/ops/publish_website.py", args.includes("--dry-run") ? "--check" : "--prepare"])) !==
      0
  )
    throw Error("website host configuration unavailable");
  // The live configured producer authenticates the destination when it reads
  // the bucket's version authority, before entering the compiler.
  if (
    !website &&
    !producer &&
    !args.includes("--dry-run") &&
    (await invoke(["srcs/ops/publish-transport.py", "--preflight"])) !== 0
  )
    throw Error("publication destination preflight failed; build was not started");
  process.env.AIRI_COMPILER_OUTPUT_ROOT ??= publicationOutputRoot(args);
  const websiteStageId = website ? randomUUID() : undefined;
  const reportFile = process.env.AIRI_COMPILER_REPORT;
  let stagedDelivery, finalDelivery;
  const run = async (argv, cwd, environment, options) => {
    // Website success must never be recorded as a private bucket publication.
    if (website && argv[0] === "srcs/ops/build_stamp.py") return argv[1] === "decide" ? 1 : 0;
    const command =
      argv[0] === "srcs/ops/upload_to_s3.py"
        ? [website ? "srcs/ops/publish_website.py" : "srcs/ops/publish-transport.py", ...argv.slice(1)]
        : argv;
    return invoke(
      command,
      cwd,
      {
        ...environment,
        ...(website
          ? { AIRI_WEBSITE_STAGE_ID: websiteStageId, AIRI_WEBSITE_STAGE_OWNER: String(process.pid) }
          : {}),
      },
      command[0] === "srcs/ops/publish-transport.py" && reportFile
        ? {
            ...options,
            onDelivery(value) {
              if (environment.AIRI_PUBLICATION_STAGE_ONLY === "1") stagedDelivery = value;
              else finalDelivery = value;
            },
          }
        : options,
    );
  };
  const output = path.resolve(process.env.AIRI_COMPILER_OUTPUT_ROOT);
  // One workflow orders publishers while body/native writers retain their own
  // short or compute-only leases. Ready immutable bytes can travel in parallel.
  const publicationLease = await acquirePublicationLease(output);
  let failure, releaseNativeMemo;
  try {
    if (producer) {
      const result = await buildAndPublish({
        buildArgs,
        args,
        ...(website
          ? { target: { kind: "website", args, stageId: websiteStageId, ownerPid: process.pid } }
          : {}),
      });
      const state = result.dryRun ? "dry-run" : result.skipped ? "unchanged" : "uploaded";
      if (result.dryRun)
        console.log(
          `预览：${args.includes("--pre") ? "PRE" : "正式"} · ${result.transfer.finalUploaded} 个候选对象`,
        );
      console.log(`[publish] ${state} (${website ? "private website; " : ""}body + live native maps)`);
      return;
    }
    // Keep prepared native memo heads alive across the committed body/native
    // handoff while the single publication lease orders destination staging.
    const artifactRoot = path.join(projectRootPath, projectConfig.site.buildCacheDir, "compiler", "shared");
    await mkdir(artifactRoot, { recursive: true });
    releaseNativeMemo = await acquireReader(artifactRoot, { purpose: "full native workflow" });
    await mainCommandService(
      [
        "build",
        ...buildArgs,
        "--map-delivery",
        mapDelivery,
        "--audience",
        "publish",
        ...(args.includes("--pre") ? ["--preview"] : []),
        ...(!website && !loopback && !args.includes("--dry-run")
          ? ["--version-authority", args.includes("--pre") ? "read" : "write"]
          : []),
      ],
      { nativePrepare: mapDelivery === "prebuilt" },
    );
    if (mapDelivery === "prebuilt") {
      const captured = Promise.withResolvers();
      const stageArgs = buildScopeArgs.filter((arg) => arg !== "--force-upload");
      const staged = publishCommand({
        namespace: args.includes("--pre") ? "pre/" : "",
        args: stageArgs,
        run,
        immutableOnly: true,
        publicationLease,
        onCaptured: (message) => captured.resolve(message),
      });
      // An already-published body may return without spawning a transport. Both
      // paths are readiness facts; a failed capture must not launch native work.
      void staged.then(
        (value) => captured.resolve(value),
        (error) => captured.reject(error),
      );
      await captured.promise;
      const results = await Promise.allSettled([
        staged,
        buildFrozenMinimap({
          args: [
            ...(options.all ? ["--all"] : options.collections.flatMap((name) => ["--collection", name])),
            ...(options.profile ? ["--profile", options.profile] : []),
          ],
        }),
      ]);
      for (const result of results) if (result.status === "rejected") throw result.reason;
      const status = results[1].value;
      if (status !== 0) throw Error("thumbnail build failed: " + status);
    }
    const result = await publishCommand({
      namespace: args.includes("--pre") ? "pre/" : "",
      args,
      run,
      publicationLease,
    });
    if (reportFile && finalDelivery) {
      try {
        const report = JSON.parse(await readFile(reportFile, "utf8"));
        if (report.generation === finalDelivery.generation) {
          const publicationTransfer = {
            generation: finalDelivery.generation,
            committed: result.committed,
            dryRun: result.dryRun,
            scope: "successful-publication-object-bodies",
            requests: { PUT: (stagedDelivery?.uploaded ?? 0) + finalDelivery.uploaded },
            bytes: (stagedDelivery?.bytes ?? 0) + finalDelivery.bytes,
            stagedUploaded: stagedDelivery?.uploaded ?? 0,
            stagedUnchanged: stagedDelivery?.unchanged ?? 0,
            finalUploaded: finalDelivery.uploaded,
            finalUnchanged: finalDelivery.unchanged,
            planned: finalDelivery.planned,
            staged: stagedDelivery,
            final: finalDelivery,
          };
          await atomicWrite(reportFile, JSON.stringify({ ...report, publicationTransfer }));
        } else console.warn("[publish] 构建报告对应另一版，未追加发布计量");
      } catch (error) {
        console.warn("[publish] 未能追加发布计量", error);
      }
    }
    console.log(
      `[publish] ${result.dryRun ? "dry-run" : result.committed ? "uploaded" : "unchanged"} (body + ${mapDelivery === "prebuilt" ? "prebuilt native maps" : "live native maps"})`,
    );
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await finishWithCleanup(failure, [
      ...(website
        ? [
            async () => {
              const status = await invoke(["srcs/ops/publish_website.py"], projectRootPath, {
                AIRI_WEBSITE_STAGE_ID: websiteStageId,
                AIRI_WEBSITE_STAGE_DISCARD: "1",
              });
              if (status !== 0) throw Error("website staging cleanup failed: " + status);
            },
          ]
        : []),
      () => releaseNativeMemo?.(),
      () => publicationLease.release(),
    ]);
  }
});
