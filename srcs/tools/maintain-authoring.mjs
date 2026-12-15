#!/usr/bin/env node
import { maintainAuthoring } from "../compiler/authoring/authoring-maintenance.mjs";
import { runCompilerCli } from "../compiler/execution/diagnostics.mjs";

await runCompilerCli(
  async () => {
    const args = process.argv.slice(2),
      renames = [];
    let dryRun = false;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--dry-run") dryRun = true;
      else if (args[i] === "--rename" && args[i + 1] && args[i + 2]) renames.push([args[++i], args[++i]]);
      else
        throw Error(
          "用法：make author [DRY_RUN=1] 或 make author ACTION=rename FROM=docs/旧名.md TO=docs/新名.md",
        );
    }
    const report = await maintainAuthoring({ renames, dryRun });
    for (const [from, to] of report.renames) console.log(from + " → " + to);
    for (const diagnostic of report.diagnostics) console.log(diagnostic);
    console.log((dryRun ? "待维护 " : "已维护 ") + report.changed.length + " 个文件");
  },
  { stage: "文档维护" },
);
