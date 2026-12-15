/** Owned teaching resources only; never follow symlinks into frozen/external sources. */
import fs from "node:fs/promises";
import path from "node:path";
import { format as prettierFormat } from "prettier";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { clangFormat } from "./clang-format.mjs";
import { RESOURCE_RUNTIME } from "../scripts/config/resource-layout.mjs";
import { projectRequestKey } from "../compiler/symbols/symbols-contract.mjs";
import { analyzeCodeBlock } from "../scripts/authoring/comments/code-annotations.mjs";
import { scanEditableMarkdownFences } from "./markdown-fences.mjs";
import { formatFence } from "../render/code/comment-format.mjs";
import { implicitSourceUnits } from "../compiler/source/bindings/source-implicit.mjs";
import { jsonTree } from "../compiler/document/domain/example-json.mjs";
import { projectExampleJson as project } from "../compiler/kernel/example.ts";
import { safeExamplePathSync } from "../compiler/document/domain/example-bindings.mjs";
export { checkExampleBindings } from "../compiler/document/domain/example-bindings.mjs";

export function formatExampleJson(text) {
  const { value } = jsonTree(text);
  return JSON.stringify(value, null, 2) + "\n";
}

export async function safeExamplePath(root, exampleRoot, relative) {
  return safeExamplePathSync(root, exampleRoot, relative);
}

const omitted = new Set(["target", "build", "build-verify", "vendor", "node_modules", "data"]);
const goFormatters = new Map();
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
// gofmt comes from the Go toolchain the example source's own index declares on
// this host, so a collection's formatting follows its indexing toolchain.
async function ownedGoFormatter(root, exampleSource) {
  if (process.env.DOCS_GOFMT) return process.env.DOCS_GOFMT;
  const key = root + "\0" + exampleSource;
  if (!goFormatters.has(key))
    goFormatters.set(
      key,
      (async () => {
        // The host descriptor is a sparse override. An existing index may
        // use the logical producer directly and have no host row at all.
        const runtime = await fs
          .readFile(path.join(root, RESOURCE_RUNTIME), "utf8")
          .then(JSON.parse, (error) => {
            if (error.code !== "ENOENT") throw error;
          });
        const lock = JSON.parse(await fs.readFile(path.join(root, "symbols.lock.json"), "utf8"));
        const logical = lock.projects?.[exampleSource];
        const local = runtime?.projects?.[exampleSource];
        const project =
          logical &&
          local?.configuration &&
          runtime.host?.platform === process.platform &&
          runtime.host?.arch === process.arch &&
          local.logicalRequest === projectRequestKey(exampleSource, logical) &&
          local.resolvedRequest ===
            projectRequestKey(exampleSource, { ...logical, configuration: local.configuration })
            ? local
            : logical;
        const provider = project?.configuration?.partialProviders?.find((item) => item?.backend === "go");
        const asset = provider?.server?.sourceAsset;
        if (typeof asset?.path !== "string" || typeof asset.sha256 !== "string")
          throw Error(
            `示例来源 ${exampleSource} 在本机索引运行时中没有 Go 工具链；先准备索引运行时或设置 DOCS_GOFMT`,
          );
        const bytes = await fs.readFile(path.join(root, asset.path));
        if (sha256(bytes) !== asset.sha256)
          throw Error("Go toolchain manifest digest differs: " + asset.path);
        const manifest = JSON.parse(bytes);
        for (const item of manifest.roots ?? []) {
          const entry = item.files.find((file) => file.path === "bin/gofmt");
          if (!entry) continue;
          let binary = path.join(item.root, entry.path),
            tool;
          try {
            tool = await fs.readFile(binary);
          } catch (error) {
            if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
            // The lock can name the original producer's home directory.
            // Resolve the same SDK locally without bootstrapping gopls.
            const { prepareGoSdkInstallation } =
              await import("../compiler/index/go/index-go-sdk-installation.mjs");
            const sdk = await prepareGoSdkInstallation(root);
            binary = path.join(sdk.directory, entry.path);
            tool = await fs.readFile(binary);
          }
          if (sha256(tool) !== entry.sha256) throw Error("gofmt toolchain digest differs");
          return binary;
        }
        throw Error("declared Go toolchain contains no gofmt; set DOCS_GOFMT explicitly");
      })(),
    );
  try {
    return await goFormatters.get(key);
  } catch (error) {
    goFormatters.delete(key);
    throw error;
  }
}
export async function ownedExampleFiles(root, exampleRoot) {
  const output = [],
    base = await safeExamplePath(root, exampleRoot, "README.md");
  async function walk(directory, prefix = "") {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || omitted.has(entry.name)) continue;
      const relative = prefix + entry.name;
      if (entry.isSymbolicLink()) throw Error(`example symlink is not allowed: ${relative}`);
      if (entry.isDirectory()) await walk(path.join(directory, entry.name), relative + "/");
      else if (entry.isFile() && /\.(?:json|ya?ml|go|cpp|h|java)$/u.test(relative)) output.push(relative);
    }
  }
  await walk(path.dirname(base));
  return output.sort();
}

export async function formatExampleFile(relative, text, { root, exampleSource } = {}) {
  if (relative.endsWith(".json")) return formatExampleJson(text);
  if (/\.ya?ml$/u.test(relative)) return prettierFormat(text, { parser: "yaml", tabWidth: 2 });
  if (relative.endsWith(".go")) {
    const result = spawnSync(await ownedGoFormatter(root, exampleSource), [], {
      input: text,
      encoding: "utf8",
    });
    if (result.error || result.status)
      throw Error(`gofmt failed: ${relative}: ${result.error?.message ?? result.stderr}`);
    return result.stdout;
  }
  const java = relative.endsWith(".java");
  const style = java
    ? "{BasedOnStyle: Google, ColumnLimit: 100}"
    : "{BasedOnStyle: LLVM, IndentWidth: 4, ColumnLimit: 100}";
  const result = spawnSync(await clangFormat(), [`--style=${style}`, `--assume-filename=${relative}`], {
    input: text,
    encoding: "utf8",
  });
  if (result.error || result.status)
    throw Error(`clang-format failed: ${relative}: ${result.error?.message ?? result.stderr}`);
  return result.stdout;
}

/** Re-anchor existing explanations by JSON pointer, not by unstable physical lines. */
export function formatJsonExcerpt(display, meta, replacement) {
  const analysis = analyzeCodeBlock({ text: display, language: "json", meta });
  const old = jsonTree(analysis.sourceText),
    explanations = new Map(),
    inline = new Set(),
    endings = new Map();
  for (const annotation of analysis.annotations) {
    const opening = old.nodes.find((node) => node.line === annotation.line);
    const closing = [...old.nodes]
      .reverse()
      .find((node) => node.end === annotation.line && node.end !== node.line);
    if (opening) {
      explanations.set(opening.pointer, annotation.text);
      if (opening.line === opening.end) inline.add(opening.pointer);
    } else if (closing) endings.set(closing.pointer, annotation.text);
    else
      throw Error(
        `unattached JSON explanation on line ${annotation.line + 1}; normalize trailing comments first`,
      );
  }
  // JSON null is a value selected by a pointer (for example Grafana's id).
  const pretty = JSON.stringify(replacement === undefined ? old.value : replacement, null, 2);
  const next = jsonTree(pretty),
    lines = pretty.split("\n");
  for (const node of next.nodes) {
    // One explanation can cover a whole array or object on its line.
    // Keep that unit intact. Only remove indentation inserted by stringify,
    // leaving spaces inside JSON strings and independently annotated rows alone.
    if (inline.has(node.pointer) && node.end > node.line) {
      lines[node.line] +=
        lines
          .slice(node.line + 1, node.end)
          .map((line) => line.trim())
          .join(" ") + lines[node.end].trim();
      lines.fill(null, node.line + 1, node.end + 1);
    }
    if (explanations.has(node.pointer)) lines[node.line] += `    // ${explanations.get(node.pointer)}`;
    if (endings.has(node.pointer)) lines[node.end] += `    // ${endings.get(node.pointer)}`;
  }
  return formatFence(lines.filter((line) => line !== null).join("\n"), "json doc-comments");
}

export async function formatExampleExcerpts(markdown, root, exampleRoot) {
  const lines = markdown.split("\n"),
    changes = [],
    failures = [];
  const bound = new Set(
    implicitSourceUnits(markdown).flatMap((unit) => (unit.excerpt ? [unit.excerpt.position.start.line] : [])),
  );
  for (const fence of scanEditableMarkdownFences(markdown).reverse()) {
    if (
      !fence.closed ||
      fence.lang !== "json" ||
      fence.meta.includes("skip-comment-check") ||
      bound.has(fence.line)
    )
      continue;
    const text = lines.slice(fence.line, fence.end - 1).join("\n");
    const asset = /(?:^|\s)example-asset=(\S+)/u.exec(fence.meta)?.[1];
    let replacement;
    try {
      if (asset) {
        const file = await safeExamplePath(root, exampleRoot, asset);
        replacement = project(
          jsonTree(await fs.readFile(file, "utf8")).value,
          /(?:^|\s)example-pointer=(\S*)/u.exec(fence.meta)?.[1] ?? "",
          /(?:^|\s)example-fields=(\S+)/u.exec(fence.meta)?.[1],
        );
      }
      const next = formatJsonExcerpt(text, fence.meta, replacement);
      if (next !== text) {
        lines.splice(fence.line, fence.end - fence.line - 1, ...next.split("\n"));
        if (!fence.meta.split(/\s/u).includes("doc-comments")) lines[fence.line - 1] += " doc-comments";
        changes.push({ line: fence.line, asset: asset ?? null });
      }
    } catch (error) {
      failures.push({ line: fence.line, message: error.message });
    }
  }
  return { text: lines.join("\n"), changes, failures };
}
