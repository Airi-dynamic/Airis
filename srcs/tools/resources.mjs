#!/usr/bin/env node
/** One operational entry; source synchronization, collection and maintenance
 * keep their existing transactions, leases and correctness checks. */
import { projectRootPath as root } from "../scripts/project-location.mjs";
import {
  resourceInventory,
  verifyResourceIndexes,
} from "../compiler/execution/resources/resource-inventory.mjs";
import { ensureProgress } from "../platform/task-progress.mjs";
import { runCommand } from "../platform/process.mjs";
import { runCompilerCli } from "../compiler/execution/diagnostics.mjs";

await ensureProgress(import.meta.url, "外部源码与索引资源");

function printScope(inventory) {
  for (const consumer of inventory.consumers) {
    console.log(`\n${consumer.id} · 符号 ${consumer.symbols}`);
    for (const { project, indexed, sourceOnly } of consumer.usage) {
      const published = indexed.filter((entry) => entry.mode === "publish").length;
      console.log(
        `  ${project}  索引候选 ${indexed.length} 篇（发布 ${published}） · 仅来源 ${sourceOnly.length} 篇`,
      );
    }
    for (const source of consumer.sourceSelections)
      if (source.indexing === "off") console.log(`  ${source.id}  仅来源（集合配置）`);
  }
  console.log(`\n声明的依赖资源 ${inventory.dependencies.length} 项`);
  for (const index of inventory.indexes) {
    const { configuredFiles, providers, observed } = index.scope;
    console.log(
      `  ${index.id} · 配置输入 ${configuredFiles ?? "未列文件表"} · 本机索引文件 ${observed?.files ?? "未取得"} · ${index.receipt}`,
    );
    for (const { backend, policy, seeds } of providers)
      console.log(
        `    ${backend} · 项目边界 ${policy.externalPolicy ?? "默认"} · 交付 ${policy.deliveryPolicy ?? "默认"}${policy.implementationPolicy ? " · 实现 " + policy.implementationPolicy : ""}${seeds === null ? "" : " · 入口 " + seeds}`,
      );
    for (const row of observed?.scopes ?? []) {
      const largest = Object.entries(row.externalOwners)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4);
      console.log(
        `    回执 · 入口 ${row.seeds} · 交付 ${row.files} 文件 · 外部 ${row.externalFiles}${largest.length ? "（" + largest.map(([name, count]) => name + " " + count).join("，") + "）" : ""}`,
      );
      if (row.totals)
        console.log(
          `    请求 ${row.totals.requests ?? "未记录"} · 源码 ${row.totals.sourceBytes ?? "未记录"} 字节`,
        );
    }
  }
}

await runCompilerCli(
  async () => {
    const [action = "status", ...args] = process.argv.slice(2),
      collections = [],
      projects = [];
    let json = false,
      apply = false;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--json") json = true;
      else if (args[i] === "--apply") apply = true;
      else if (
        ["--collection", "--project"].includes(args[i]) &&
        args[i + 1] &&
        !args[i + 1].startsWith("--")
      )
        (args[i++] === "--collection" ? collections : projects).push(args[i]);
      else throw Error("resources: unexpected argument " + args[i]);
    }
    if (!["status", "scope", "sync", "verify", "prepare", "gc"].includes(action))
      throw Error("resources: ACTION=status|scope|sync|verify|prepare|gc");
    if (apply && action !== "gc") throw Error("--apply is only supported for resource gc");
    if (action === "gc" && (collections.length || projects.length))
      throw Error("resource gc maintains the workspace cache; collection/project selection is not supported");
    if (["prepare", "verify"].includes(action) && !collections.length && !projects.length)
      throw Error(
        "resource preparation/verification requires COLLECTION or PROJECTS; no implicit full recollection",
      );
    if (collections.length && projects.length) throw Error("select COLLECTION or PROJECTS, not both");

    const run = (command, argv) =>
      runCommand(command, argv, process.env, {
        cwd: root,
        forwardSignals: true,
      });

    if (action === "gc") {
      await run(process.execPath, [
        "srcs/tools/workspace-cache-maintenance.mjs",
        ...(apply ? ["--apply"] : []),
        "--json",
      ]);
    } else {
      if (["sync", "prepare", "verify"].includes(action))
        await (
          await import("../compiler/authoring/authoring-maintenance.mjs")
        ).maintainIndexDeclarations({ root });
      const inventory = await resourceInventory(root, { collections, projects, scope: action === "scope" });
      const gitProjects = projects.filter((id) =>
        inventory.indexes.some((row) => row.id === id && row.kind !== "local"),
      );
      const sourceArguments = [
        ...collections.flatMap((id) => ["--collection", id]),
        ...gitProjects.flatMap((id) => ["--project", id]),
      ];
      const selected = inventory.indexes
        .filter(
          (row) =>
            row.receipt !== "disabled" &&
            (projects.length ||
              inventory.consumers.some((consumer) => consumer.indexProjects.includes(row.id))),
        )
        .map((row) => row.id);
      const verificationSourceArgs = ["--source-only", ...sourceArguments];
      if (action === "scope") {
        if (json) console.log(JSON.stringify(inventory, null, 2));
        else printScope(inventory);
      } else if (action === "status") {
        if (json) console.log(JSON.stringify(inventory, null, 2));
        else {
          console.log("Resource declarations: config/resources/{sources,dependencies,indexes}");
          for (const row of inventory.sources.concat(inventory.dependencies))
            console.log(
              `${row.kind} ${row.id} ${row.declaredRevision ?? "local"} ${row.location ?? "MISSING"}`,
            );
          for (const row of inventory.indexes)
            console.log(
              `index ${row.id} ${row.receipt} origin=${row.origin} consumers=${row.consumers.join(",")} request=${row.request}`,
            );
          console.log(
            "Presence is not verification. ACTION=verify prepares selected resources and validates them; ACTION=prepare generates missing indexes.",
          );
          if (inventory.runtime.error) console.log("Host runtime: " + inventory.runtime.error);
        }
      } else if (action === "sync") {
        if (!projects.length || gitProjects.length)
          await run("python3", ["srcs/ops/project_sources.py", "sync", ...sourceArguments]);
      } else {
        if (!projects.length || gitProjects.length)
          await run("python3", ["srcs/ops/project_sources.py", "sync", ...verificationSourceArgs]);
        if (selected.length)
          await run(process.execPath, [
            "srcs/compiler/semantic-index.mjs",
            ...selected.flatMap((id) => ["--project", id]),
          ]);
        if (action === "verify") {
          if (!projects.length || gitProjects.length)
            await run("python3", ["srcs/ops/project_sources.py", "verify", ...verificationSourceArgs]);
          await verifyResourceIndexes(root, selected);
        }
      }
    }
  },
  { stage: "资源准备" },
);
