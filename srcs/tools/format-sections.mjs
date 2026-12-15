#!/usr/bin/env node
/** Section mirror formatter. Writes a native heading directly above every `section` fence that
 * repeats its topic (`section title`: `#` + title), so plain Markdown viewers get an outline.
 * The compiler ignores adjacent mirrors; a heading directly
 * above a fence is always treated as that fence's mirror and rewritten. */
import { readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatSectionMirrors } from "../scripts/markdown/format-section-mirrors.mjs";
export { formatSectionMirrors } from "../scripts/markdown/format-section-mirrors.mjs";
import { collectionIncluded } from "../scripts/config/collection-selection.mjs";
import { projectConfig, projectRootPath } from "../scripts/project-config.mjs";
import { ioConcurrency, mapPool } from "../scripts/config/hardware.mjs";

async function collectMarkdownFiles(target, root = target, excluded = []) {
  const targetStat = await stat(target);
  if (targetStat.isFile()) return target.endsWith(".md") ? [target] : [];
  if (!targetStat.isDirectory()) return [];
  const relative = path.relative(root, target).split(path.sep).join("/");
  if (relative && !collectionIncluded(relative, { excluded })) return [];
  const entries = await readdir(target, { withFileTypes: true });
  const nested = await Promise.all(
    entries
      .filter((entry) => !entry.name.startsWith("."))
      .map((entry) => collectMarkdownFiles(path.join(target, entry.name), root, excluded)),
  );
  return nested.flat();
}

function parseArgs(argv) {
  const options = { mode: "dry-run", targets: [] };
  for (const arg of argv) {
    if (arg === "--write") options.mode = "write";
    else if (arg === "--check") options.mode = "check";
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg.startsWith("-")) throw new Error(`unknown option: ${arg}`);
    else options.targets.push(path.resolve(arg));
  }
  return options;
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(`Usage: node tools/format-sections.mjs [--check|--write] <file-or-directory...>

Directories skip collections in project.yaml collections.excludeDefault.
Formatting the full document tree skips generated playground documents.
  --check   list files whose mirrors are missing or stale; exit 1 when any
  --write   rewrite mirrors in place (default is a non-mutating dry run)`);
    return;
  }
  if (!options.targets.length) throw new Error("at least one Markdown file or directory is required");
  const excluded = projectConfig.collections?.excludeDefault ?? [];
  const sourceRoot = path.resolve(projectRootPath, projectConfig.site.srcRoot);
  const files = [
    ...new Set(
      (
        await Promise.all(
          options.targets.map((target) =>
            collectMarkdownFiles(
              target,
              target,
              target === sourceRoot ? [...excluded, "playground"] : excluded,
            ),
          ),
        )
      ).flat(),
    ),
  ].sort();
  const results = await mapPool(files, ioConcurrency(), async (file) => {
    const source = await readFile(file, "utf8");
    const { output, changes } = formatSectionMirrors(
      source,
      /(?:^|\/)docs\//u.test(file) ? { filename: file } : {},
    );
    if (changes && options.mode === "write") {
      const temporary = `${file}.format-sections-${process.pid}`;
      await writeFile(temporary, output);
      await rename(temporary, file);
    }
    return { file, changes };
  });
  const changed = results.filter((result) => result.changes);
  for (const { file, changes } of changed)
    console.log(`${path.relative(process.cwd(), file)}: ${changes} 处镜像标题`);
  const verb = options.mode === "write" ? "已更新" : "需更新";
  console.log(
    `${files.length} 个文件，${verb} ${changed.length} 个（${changed.reduce((n, r) => n + r.changes, 0)} 处）`,
  );
  if (options.mode === "check" && changed.length) {
    console.error("镜像标题与 section 不一致；运行 npm run docs:format");
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 2;
  });
}
