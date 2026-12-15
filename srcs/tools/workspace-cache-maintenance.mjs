#!/usr/bin/env node
import path from "node:path";
import { readFile } from "node:fs/promises";
import { projectRootPath } from "../scripts/project-location.mjs";
import { loadCacheSettings } from "../scripts/config-runtime.mjs";
import { maintainWorkspaceCaches } from "../compiler/space/workspace-cache-maintenance.mjs";

const args = process.argv.slice(2);
if (args.some((arg) => !["--apply", "--json"].includes(arg))) {
  console.error("用法：workspace-cache-maintenance.mjs [--apply] [--json]");
  process.exit(2);
}
const result = args.includes("--apply")
  ? await maintainWorkspaceCaches(projectRootPath, { force: true })
  : await readFile(
      path.join(
        projectRootPath,
        loadCacheSettings(projectRootPath).buildCacheDir,
        "workspace-maintenance.json",
      ),
      "utf8",
    )
      .then(JSON.parse)
      .catch((error) => {
        if (error.code === "ENOENT") return { status: "not-yet-run" };
        throw error;
      });
console.log(JSON.stringify(result, null, 2));
if (!args.includes("--apply") && !args.includes("--json"))
  console.log(
    "以上是最近一次维护记录。立即维护：make space ACTION=disk APPLY=1；渲染回收预览：make space ACTION=cache DRY_RUN=1。",
  );
