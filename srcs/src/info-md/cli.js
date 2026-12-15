#!/usr/bin/env node

import { runCompilerCli } from "../../compiler/execution/diagnostics.mjs";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { Command, Option } from "commander";
import { availableMermaidThemes, availableThemes, compileMarkdown } from "./converter.js";
import { createNodeMermaidRenderer } from "./mermaid-node.js";
import { exportFiles } from "./export-files.js";

const program = new Command();

program
  .name("info-md")
  .description("将 Markdown 转换为可粘贴到 INFO/Confluence 源码编辑器的 HTML")
  .argument("<input...>", "Markdown 文件或包含 Markdown 的目录")
  .option("-o, --output <file>", "输出文件（仅限单个输入文件）")
  .option("-d, --out-dir <directory>", "批量输出目录")
  .addOption(
    new Option("-f, --format <format>", "输出格式").choices(["storage", "preview"]).default("storage"),
  )
  .addOption(new Option("-t, --theme <theme>", "视觉主题，默认 info").choices(availableThemes))
  .option("-s, --space <key>", "内部页面链接的默认空间 key")
  .option("--table-width <width>", "表格宽度，例如 100% 或 900px；默认 100%")
  .option("--breaks", "将 Markdown 中的普通换行转换成 <br/>")
  .option("--allow-html", "允许 Markdown 中的原始 HTML（仅用于可信文件）")
  .option("--no-mermaid", "不渲染 Mermaid，将其保留为代码块")
  .addOption(new Option("--mermaid-theme <theme>", "Mermaid 主题").choices(availableMermaidThemes))
  .option("--mermaid-background <color>", "Mermaid PNG 背景色，例如 #ffffff")
  .option("--mermaid-scale <number>", "Mermaid PNG 像素倍率（1-4）", Number)
  .option("--mermaid-max-width <pixels>", "Mermaid 最大逻辑宽度（320-4096）", Number)
  .option("--copy", "单文件转换后复制结果到剪贴板")
  .option("--stdout", "将单文件结果写到标准输出，不创建文件")
  .option("--no-cursor", "不在片段首尾添加 Confluence 光标段落")
  .showHelpAfterError()
  .parse();

const inputs = program.args;
const flags = program.opts();

async function collectMarkdownFiles(inputPath, basePath) {
  const absolute = path.resolve(inputPath);
  const stats = await stat(absolute);
  if (stats.isFile()) {
    const base = basePath || path.dirname(absolute);
    return [{ file: absolute, relative: path.relative(base, absolute) }];
  }
  if (!stats.isDirectory()) return [];

  const files = [];
  const base = basePath || absolute;
  const entries = await readdir(absolute, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const child = path.join(absolute, entry.name);
    if (entry.isDirectory()) files.push(...(await collectMarkdownFiles(child, base)));
    else if (/\.(?:md|markdown)$/i.test(entry.name)) {
      files.push({ file: child, relative: path.relative(base, child) });
    }
  }
  return files;
}

function copyToClipboard(content) {
  if (process.platform === "darwin") {
    execFileSync("pbcopy", { input: content });
    return;
  }
  if (process.platform === "win32") {
    execFileSync("clip", { input: content });
    return;
  }
  try {
    execFileSync("wl-copy", { input: content });
  } catch {
    execFileSync("xclip", ["-selection", "clipboard"], { input: content });
  }
}

async function render(source, renderMermaid) {
  const options = Object.fromEntries(
    Object.entries({
      allowHtml: flags.allowHtml || undefined,
      breaks: flags.breaks || undefined,
      space: flags.space,
      tableWidth: flags.tableWidth,
      theme: flags.theme,
    }).filter(([, value]) => value !== undefined),
  );
  const mermaid = Object.fromEntries(
    Object.entries({
      enabled: flags.mermaid === false ? false : undefined,
      theme: flags.mermaidTheme,
      background: flags.mermaidBackground,
      scale: flags.mermaidScale,
      maxWidth: flags.mermaidMaxWidth,
    }).filter(([, value]) => value !== undefined),
  );
  if (Object.keys(mermaid).length) options.mermaid = mermaid;
  const compiled = await compileMarkdown(source, { ...options, renderMermaid });
  if (!compiled.ok) {
    throw new Error(
      compiled.diagnostics
        .filter((item) => item.severity === "error")
        .map((item) => `第 ${item.lineStart}-${item.lineEnd} 行：${item.message}`)
        .join("\n"),
    );
  }
  let output = flags.format === "preview" ? compiled.previewHtml : compiled.storageHtml;
  if (flags.cursor === false && flags.format === "storage") {
    output = output
      .replace(/^<p class="auto-cursor-target"><br\/><\/p>\n/, "")
      .replace(/\n<p class="auto-cursor-target"><br\/><\/p>\n$/, "\n");
  }
  return { output, compiled };
}

async function planOutputs(files) {
  if (flags.stdout) return files;
  const inputs = new Set();
  for (const { file } of files) {
    inputs.add(await realpath(file));
    inputs.add(path.join(await realpath(path.dirname(file)), path.basename(file)));
  }
  const outputs = new Set();
  const jobs = [];
  const suffix = flags.format === "preview" ? ".preview.html" : ".html";
  for (const { file, relative } of files) {
    const base = flags.outDir ? path.resolve(flags.outDir, relative) : file;
    const target = flags.output
      ? path.resolve(flags.output)
      : base.replace(/\.(?:md|markdown)$/i, "") + suffix;
    const directory = path.dirname(target);
    await mkdir(directory, { recursive: true });
    const outputPath = path.join(await realpath(directory), path.basename(target));
    if (inputs.has(outputPath)) throw new Error(`输出会覆盖输入文件：${target}`);
    if (outputs.has(outputPath)) throw new Error(`多个输入会写入同一个文件：${target}`);
    outputs.add(outputPath);
    jobs.push({ file, outputPath });
  }
  // A later job may need an earlier target as its parent directory.
  for (const { outputPath } of jobs) {
    const entry = await stat(outputPath).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (entry?.isDirectory()) throw new Error(`输出路径是目录：${outputPath}`);
  }
  return jobs;
}

async function main() {
  const groups = await Promise.all(inputs.map((input) => collectMarkdownFiles(input)));
  const filesByPath = new Map(groups.flat().map((entry) => [entry.file, entry]));
  const files = [...filesByPath.values()].sort((left, right) => left.file.localeCompare(right.file));
  if (files.length === 0) throw new Error("没有找到 Markdown 文件");
  if ((flags.output || flags.stdout || flags.copy) && files.length !== 1) {
    throw new Error("--output、--stdout 和 --copy 只能用于单个输入文件");
  }

  const jobs = await planOutputs(files);
  let clipboard;
  const mermaidRenderer = createNodeMermaidRenderer();
  try {
    const convert = async (job) => {
      const { file } = job;
      const source = await readFile(file, "utf8");
      const { output: result, compiled } = await render(source, mermaidRenderer).catch((error) => {
        throw new Error(`${file}：${error.message}`, { cause: error });
      });
      if (flags.copy) clipboard = result;
      job.stats = compiled.stats;
      job.diagnostics = compiled.diagnostics;
      return result;
    };
    if (flags.stdout) process.stdout.write(await convert(jobs[0]));
    else await exportFiles(jobs, convert);
    for (const { file, outputPath, stats, diagnostics } of jobs) {
      if (!outputPath) continue;
      const diagramNote = stats.mermaidCount ? `，${stats.mermaidCount} 张 Mermaid PNG` : "";
      process.stderr.write(
        `✓ ${path.relative(process.cwd(), file)} → ${path.relative(process.cwd(), outputPath)}${diagramNote}\n`,
      );
      for (const warning of diagnostics.filter((item) => item.severity === "warning"))
        process.stderr.write(`⚠ ${warning.message}\n`);
    }
    if (flags.copy) {
      copyToClipboard(clipboard);
      process.stderr.write("✓ 已复制到剪贴板\n");
    }
  } finally {
    await mermaidRenderer.close();
  }
}

await runCompilerCli(main, { stage: "render" });
