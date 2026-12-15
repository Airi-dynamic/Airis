#!/usr/bin/env node
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { COMMENT_FORMATS, formatMarkdown } from "../render/code/comment-format.mjs";
import { ioConcurrency, mapPool } from "../scripts/config/hardware.mjs";

async function collectMarkdownFiles(target) {
  const targetStat = await stat(target);
  if (targetStat.isFile()) return target.endsWith(".md") ? [target] : [];
  if (!targetStat.isDirectory()) return [];
  const entries = await readdir(target, { withFileTypes: true });
  const nested = await Promise.all(
    entries
      .filter((entry) => !entry.name.startsWith("."))
      .map((entry) => collectMarkdownFiles(path.join(target, entry.name))),
  );
  return nested.flat();
}

function parseArgs(argv) {
  const options = {
    mode: "dry-run",
    gap: COMMENT_FORMATS.gap,
    maxColumn: COMMENT_FORMATS.maxColumn,
    targets: [],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--write") options.mode = "write";
    else if (arg === "--check") options.mode = "check";
    else if (arg === "--gap") options.gap = Number(argv[++index]);
    else if (arg === "--max-column") options.maxColumn = Number(argv[++index]);
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg.startsWith("-")) throw new Error(`unknown option: ${arg}`);
    else options.targets.push(path.resolve(arg));
  }
  return options;
}

function printHelp() {
  console.log(`Usage: node tools/format-comments.mjs [options] <file-or-directory...>

Options:
  --check             report misalignment and exit 1 when changes are needed
  --write             apply changes (default is a non-mutating dry run)
  --gap N             minimum spaces before a comment marker (default: ${COMMENT_FORMATS.gap})
  --max-column N      do not push comments past this column (default: ${COMMENT_FORMATS.maxColumn})
  -h, --help          show this help`);
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    printHelp();
    return;
  }
  if (options.targets.length === 0) throw new Error("at least one Markdown file or directory is required");
  const files = [...new Set((await Promise.all(options.targets.map(collectMarkdownFiles))).flat())].sort();
  let changedFiles = 0;
  let changedLines = 0;

  // 并发读盘，仍按排序后的文件名逐个处理与汇报：日志与退出码不随调度变化。
  const sources = await mapPool(files, ioConcurrency(files.length), (file) => readFile(file, "utf8"));
  for (const [index, file] of files.entries()) {
    const result = formatMarkdown(sources[index], options);
    if (result.changes.length === 0) continue;
    changedFiles += 1;
    changedLines += result.changes.length;
    const label = path.relative(process.cwd(), file) || path.basename(file);
    console.log(
      `[${options.mode}] ${label}: ${result.changes.length} line(s), ${result.changedGroups} group(s)`,
    );
    if (options.mode === "dry-run") {
      for (const change of result.changes.slice(0, 12)) {
        console.log(`  L${change.line} - ${change.before}`);
        console.log(`       + ${change.after}`);
      }
      if (result.changes.length > 12) console.log(`  ... ${result.changes.length - 12} more line(s)`);
    }
    if (options.mode === "write") await writeFile(file, result.text, "utf8");
  }

  console.log(`${options.mode}: ${changedFiles} file(s), ${changedLines} line(s) need alignment`);
  if (options.mode === "check" && changedFiles > 0) process.exitCode = 1;
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 2;
});
